import { createHash } from 'node:crypto';
import { git, isAncestor, remoteInfo, startPoint, status } from './git.js';
import { gitIdentity } from './work-routing.js';
import { samePath } from './workspace-paths.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { runCheck } from './checks.js';
import { createPullRequest, findOpenPr, prEnabled, readPullRequest, repoPulls } from './integrations/pr.js';
import { reconcileMutation, runMutation } from './integrations/mutations.js';
import { managedDelivery } from './tasks.js';
const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
const digest = (command) => createHash('sha256').update(command).digest('hex');
const refHead = async (cwd, ref) => (await git(cwd, ['rev-parse', '--verify', ref + '^{commit}'])).stdout.trim();
const sameRow = (a, b) => a.repoId === b.repoId && a.target === b.target && a.fingerprint === b.fingerprint;
const acceptedPr = (pr, row) => (pr?.state === 'open' || pr?.state === 'merged') &&
  pr.head === row.head && pr.base === row.target && pr.repoId === row.repoId;

export function createTaskDelivery({ config, mcp, store, tasks, sessions, checkFor, recordCheck, capture, port, savePort, prefill, approved, complete }) {
  const records = store.db.targetDeliveries ||= {};
  const running = new Map(), starting = new Map(), finishing = new Set(), publishing = new Set();
  const selectionOf = (task) => JSON.stringify([task.workspaceId, task.branch, task.targets, task.publishTargets ?? [],
    task.description, task.sourceSnapshot?.digest ?? null]);
  const active = (task, run) => records[task.id] === run && tasks.find(task.id) === task &&
    task.assigneeSessionId === run.owner && !!sessions.find(run.owner) && !sessions.find(run.owner)?.stopping &&
    sessions.find(run.owner)?.status !== 'stopped' &&
    selectionOf(task) === run.selection && approved(task, run);
  const required = (run, target) => run.publishTargets.includes(target);
  const rowFor = (task, source, target) => task.ports.find((row) => row.repoId === source.repoId &&
    row.fingerprint === source.fingerprint && row.target === target);
  const sourceState = async (source) => {
    const snapshot = await candidateEvidence(source.cwd, config.git?.excludeFromCommit);
    if (snapshot.head !== source.head || snapshot.fingerprint !== source.evidence) fail('Исходные коммиты изменились. Повторите проверку и ревью оригинала.');
  };
  function invalidate(task, run, reason) {
    if (!active(task, run)) return;
    run.sourceChanged = true;
    for (const source of run.sources) for (const target of run.targets) {
      const row = rowFor(task, source, target);
      if (row?.check && row.check.state !== 'stale') savePort(task, { ...row, check: { ...row.check, state: 'stale', reason } });
    }
    tasks.update(task.id, { agentState: 'failed', ...(task.status === 'done' ? { status: 'review' } : {}) }, 'harness');
  }
  async function assertSource(task, run, source) {
    try { await sourceState(source); }
    catch (error) { invalidate(task, run, error.message); throw error; }
  }
  async function localState(row) {
    const [snapshot, tree, refs, st] = await Promise.all([
      candidateEvidence(row.cwd, config.git?.excludeFromCommit), gitIdentity(row.cwd),
      row.baseRef ?? startPoint(row.cwd, row.target, true), status(row.cwd, config.git?.excludeFromCommit),
    ]);
    if (tree.repo !== row.repoId || !samePath(tree.tree, row.cwd) || snapshot.head !== row.head ||
        st.branch !== row.branch || st.files.some((f) => !f.service) || !refs ||
        await refHead(row.cwd, refs) !== (row.targetBase ?? row.base)) {
      fail('Рабочее дерево, ветка или база цели изменились');
    }
    return snapshot;
  }
  const liveCheck = (row) => {
    const command = checkFor(row.workspaceId);
    return command && row.check?.state === 'passed' && row.check.head === row.head && row.check.commandDigest === digest(command);
  };
  async function assertChecked(row) {
    if (!liveCheck(row) || (await localState(row)).fingerprint !== row.check.fingerprint) fail('Нет актуальной проверки точного HEAD цели');
  }
  async function checkTarget(task, run, source, row, retry) {
    if (!row || row.status !== 'clean') return false;
    if (liveCheck(row)) {
      try { await assertChecked(row); return true; }
      catch (error) {
        savePort(task, { ...row, check: { ...row.check, state: 'stale', reason: error.message } });
        return false;
      }
    }
    const command = checkFor(row.workspaceId);
    if (!command) {
      savePort(task, { ...row, check: { state: 'awaiting', head: row.head, reason: 'Настройте «Проверку перед готово» для проекта и повторите проверку.' } });
      return false;
    }
    if (!retry && row.check && ['interrupted', 'failed'].includes(row.check.state) && row.check.commandDigest === digest(command)) return false;
    const check = { state: 'running', command, commandDigest: digest(command), head: row.head };
    savePort(task, { ...row, check });
    store.commitDb?.();
    const valid = () => active(task, run) && rowFor(task, source, row.target)?.check === check;
    try {
      const owner = sessions.find(run.owner);
      const outcome = await sessions.integrationExecution(owner, 'delivery-check:' + task.id + ':' + source.repoId + ':' + row.target, valid, async () => {
        await assertSource(task, run, source);
        const before = await localState(row);
        const result = await runCheck({ cwd: row.cwd, command, timeoutMs: (config.checks?.timeoutMin ?? 15) * 60000 });
        const after = await localState(row);
        await assertSource(task, run, source);
        if (after.fingerprint !== before.fingerprint || checkFor(row.workspaceId) !== command) fail('Снимок или команда изменились во время проверки');
        return { ...result, fingerprint: before.fingerprint };
      });
      if (!valid()) return false;
      const observed = { ...check, ...outcome, state: outcome.ok ? 'passed' : 'failed', at: Date.now() };
      savePort(task, { ...rowFor(task, source, row.target), check: observed });
      recordCheck?.(row.workspaceId, { cwd: row.cwd, command, scope: 'worktree', ...observed });
      return outcome.ok;
    } catch (error) {
      if (valid()) savePort(task, { ...rowFor(task, source, row.target), check: { ...check, state: 'stale', reason: error.message } });
      return false;
    }
  }
  function publishProof(task, source, row, patch) {
    const current = rowFor(task, source, row.target);
    if (!current || !sameRow(current, row) || current.head !== row.head) fail('Ревизия цели изменилась');
    savePort(task, { ...current, pull: { ...current.pull, ...patch } });
    store.commitDb?.();
  }
  const prIndex = (url) => Number(String(url ?? '').match(/\/(?:pulls|pull-requests)\/(\d+)(?:[/?#]|$)/i)?.[1]) || null;
  const pullRepo = (pull) => {
    const url = String(pull.html_url ?? '').match(/\/([^/]+)\/([^/]+)\/(?:pulls|pull-requests)\/\d+(?:[/?#]|$)/i);
    if (url) return url.slice(1).join('/');
    const project = typeof pull.project === 'string' ? pull.project : pull.project?.key;
    const repository = typeof pull.repository === 'string' ? pull.repository : pull.repository?.slug;
    return project && repository ? project + '/' + repository : null;
  };
  const originUrl = async (cwd) => (await git(cwd, ['remote', 'get-url', 'origin'])).stdout.trim();
  const configuredOrigin = async (cwd) => ({ ...await remoteInfo(cwd), origin: await originUrl(cwd) });
  async function remoteRefs(row) {
    const { stdout } = await git(row.cwd, ['ls-remote', '--refs', 'origin', 'refs/heads/' + row.branch, 'refs/heads/' + row.target],
      { timeoutSec: config.git?.networkTimeoutSec ?? 120 });
    const refs = new Map(stdout.trim().split(/\r?\n/).map((line) => line.split(/\s+/).reverse()));
    return { head: refs.get('refs/heads/' + row.branch), base: refs.get('refs/heads/' + row.target) };
  }
  const exactRemote = (row, refs) => refs.head === row.head && refs.base === (row.targetBase ?? row.base);
  async function observePr(task, source, row, remote, ref) {
    const index = ref?.index ?? prIndex(ref?.url);
    if (!index) fail('Сервис не подтвердил номер PR для цели');
    const provider = config.integrations.pr.server;
    publishProof(task, source, row, { index, url: ref.url, repo: remote.repo, origin: remote.origin, provider, state: 'unknown' });
    const before = await remoteRefs(row);
    const pull = await readPullRequest({ config, mcp, ...remote, index });
    if (pullRepo(pull)?.toLowerCase() !== remote.repo.toLowerCase()) fail('SourceControl не подтвердил репозиторий PR');
    if (pull.head?.name !== row.branch || pull.base?.name !== row.target) fail('Ветки PR не совпадают с проверенной целью');
    const providerHead = pull.head?.sha ?? pull.head?.commit?.sha ?? pull.head?.commit?.id ?? pull.head?.commit?.hash ?? pull.head?.commit_id;
    const base = pull.base?.sha ?? pull.base?.commit?.sha ?? pull.base?.commit?.id ?? pull.base?.commit?.hash ?? pull.base?.commit_id;
    const refs = await remoteRefs(row);
    const head = providerHead ?? (pull.state === 'open' && exactRemote(row, before) && exactRemote(row, refs) ? refs.head : null);
    if (head !== row.head || (pull.state === 'open' && base && base !== (row.targetBase ?? row.base))) fail('Сервис PR не подтвердил точные head и base');
    if (pull.state === 'open' && !exactRemote(row, refs)) fail('Ветки PR в origin больше не соответствуют проверенному снимку');
    if (pull.state === 'merged' && !refs.base) fail('Целевая ветка слитого PR отсутствует в origin');
    if (await originUrl(row.cwd) !== remote.origin) fail('origin цели изменился');
    await assertChecked(row);
    await sourceState(source);
    const proof = { head, base: row.target, state: pull.state, url: pull.html_url || ref.url, index,
      repo: remote.repo, origin: remote.origin, repoId: row.repoId, provider, reason: null };
    publishProof(task, source, row, proof);
    if (!acceptedPr(proof, row)) fail('PR закрыт без слияния');
    return proof;
  }
  async function assertReady(task, run, { refresh = false, checksOnly = false } = {}) {
    if (!run || !active(task, run) || !run.sources.length) fail('Оригинал ожидает актуальной проверки и приёмки');
    for (const source of run.sources) {
      await assertSource(task, run, source);
      for (const target of run.targets) {
        const row = rowFor(task, source, target);
        if (row?.status !== 'clean') fail('Ожидается перенос в ' + target);
        await assertChecked(row);
        if (checksOnly || !required(run, target)) continue;
        if (refresh && row.pull?.index) {
          const remote = await configuredOrigin(row.cwd);
          if (remote.repo !== row.pull.repo || remote.origin !== row.pull.origin || row.pull.provider !== config.integrations.pr.server) {
            fail('origin или SourceControl цели изменился');
          }
          await observePr(task, source, row, remote, row.pull);
        } else if (!acceptedPr(row.pull, row)) fail('Ожидается подтверждённый PR в ' + target);
      }
    }
    if (!active(task, run)) fail('Приёмка задачи изменилась');
  }
  async function finish(task, run) {
    if (run.completed || finishing.has(run)) return;
    finishing.add(run);
    try {
      await assertReady(task, run);
      await assertReady(task, run, { refresh: true });
      await complete(task, run);
      run.completed = true;
      store.commitDb?.();
    } catch {
      if (!active(task, run)) return;
      const current = run.sources.flatMap((source) => run.targets.map((target) => rowFor(task, source, target)));
      const failed = current.some((row) => row && (['failed', 'blocked'].includes(row.status) ||
        ['failed', 'stale', 'interrupted'].includes(row.check?.state) || ['unknown', 'failed', 'declined'].includes(row.pull?.state)));
      tasks.update(task.id, { agentState: failed ? 'failed' : 'waiting' }, 'harness');
    } finally { finishing.delete(run); }
  }
  function process(task, run, retry = false) {
    if (running.has(run)) return running.get(run);
    const work = (async () => {
      await Promise.allSettled(run.sources.map(async (source) => {
        await assertSource(task, run, source);
        const [primary, ...targets] = run.targets;
        const original = rowFor(task, source, primary);
        if (!await checkTarget(task, run, source, original, retry)) return;
        await Promise.allSettled(targets.map(async (target) => {
          let row = rowFor(task, source, target);
          if (!row || row.status === 'applying' || retry && ['blocked', 'failed', 'conflict'].includes(row.status)) {
            const valid = () => active(task, run);
            try {
              row = await sessions.integrationExecution(sessions.find(run.owner), 'delivery-port:' + task.id + ':' + source.repoId + ':' + target, valid, async () => {
                await assertSource(task, run, source);
                await assertChecked(rowFor(task, source, primary));
                return port(task, target, { manifest: source.manifest }, sessions.find(run.owner));
              });
            } catch (error) {
              if (valid() && !rowFor(task, source, target)?.manifest) savePort(task, {
                repoId: source.repoId, target, fingerprint: source.fingerprint, workspaceId: source.workspaceId,
                sourceHead: source.head, status: 'blocked', reason: error.message,
              });
              return;
            }
          }
          if (active(task, run)) await checkTarget(task, run, source, { ...row, workspaceId: source.workspaceId }, retry);
        }));
      }));
      if (run.publishTargets.length && !run.completed) {
        try { await assertReady(task, run, { checksOnly: true }); }
        catch { return finish(task, run); }
        for (const source of run.sources) {
          for (const target of run.publishTargets) {
            const row = rowFor(task, source, target);
            if (acceptedPr(row.pull, row)) continue;
            try {
              const { title, body } = (await prefill(row.cwd)).pr;
              await delivery.pull(task, { cwd: row.cwd, base: target, expectedHead: row.head, title, body, automatic: true });
            } catch (error) {
              const current = rowFor(task, source, target);
              if (current && active(task, run)) publishProof(task, source, row, { state: current.pull?.state ?? 'failed', reason: error.message });
            }
          }
        }
      }
      await finish(task, run);
    })().finally(() => running.delete(run));
    running.set(run, work);
    return work;
  }
  const launch = (task, run, retry) => { void process(task, run, retry); };
  const delivery = {
    start(task, worker, evidence, completion) {
      if (starting.has(task.id)) return starting.get(task.id);
      const start = (async () => {
        const selection = selectionOf(task);
        const sources = await Promise.all(evidence.map(async (item) => {
          const workspaceId = item.workspaceId ?? task.worktrees?.find((tree) => samePath(tree.path, item.cwd))?.workspaceId ?? worker.workspaceId ?? task.workspaceId;
          const manifest = await capture(task, { workspaceId, cwd: item.cwd, evidence: item });
          const identity = await gitIdentity(item.cwd);
          return { manifest, repoId: manifest.repoId ?? identity.repo, fingerprint: manifest.fingerprint,
            workspaceId: manifest.workspaceId ?? workspaceId, cwd: item.cwd, head: item.head, evidence: item.fingerprint };
        }));
        if (!sources.length) fail('Нет принятых рабочих деревьев оригинала');
        const run = { owner: worker.id, targets: [...task.targets], publishTargets: [...(task.publishTargets ?? [])], selection, sources, completion };
        if (task.assigneeSessionId !== worker.id) fail('Сессия больше не владеет задачей');
        const existing = records[task.id];
        if (existing?.owner === worker.id && existing.selection === selection &&
            JSON.stringify(existing.sources) === JSON.stringify(sources)) {
          if (existing.completion.nativeId !== completion.nativeId || existing.completion.reviewAttempt !== completion.reviewAttempt) {
            existing.completion = completion;
            existing.completed = false;
            store.commitDb?.();
          }
          launch(task, existing, false);
          return;
        }
        for (const source of sources) {
          const target = run.targets[0];
          const ref = await startPoint(source.cwd, target, true);
          if (!ref) fail('Не найдена основная база ' + target);
          const [targetBase, branch] = await Promise.all([refHead(source.cwd, ref), git(source.cwd, ['symbolic-ref', '--short', 'HEAD']).then((r) => r.stdout.trim())]);
          const row = { ...rowFor(task, source, target), target, targetBase, branch, cwd: source.cwd, head: source.head,
            sourceHead: source.head, workspaceId: source.workspaceId, repoId: source.repoId, fingerprint: source.fingerprint, status: 'clean', primary: true };
          await localState(row);
          await sourceState(source);
          savePort(task, row);
        }
        if (task.assigneeSessionId !== worker.id || selectionOf(task) !== selection) fail('Выбор целей или сессия задачи изменились');
        records[task.id] = run;
        tasks.update(task.id, { agentState: 'checking', ...(task.status === 'done' ? { status: 'review' } : {}) }, 'harness');
        store.commitDb?.();
        launch(task, run, false);
      })().finally(() => starting.delete(task.id));
      starting.set(task.id, start);
      return start;
    },
    retry(task) {
      const run = records[task.id];
      if (!run || !active(task, run)) fail('Ожидается проверенный снимок оригинала');
      launch(task, run, true);
      return { ok: true };
    },
    hasRun: (task) => !!records[task.id],
    sourceChanged: (task) => records[task.id]?.sourceChanged === true,
    portSettled(task) {
      const run = records[task.id];
      if (!run || !active(task, run)) return;
      const current = running.get(run);
      if (current) void current.finally(() => active(task, run) && launch(task, run, false));
      else launch(task, run, false);
    },
    committed(cwd, head) {
      for (const task of tasks.all()) {
        const run = records[task.id];
        if (run?.sources.some((source) => samePath(source.cwd, cwd) && source.head !== head)) {
          invalidate(task, run, 'Исходные коммиты изменились. Повторите проверку и ревью оригинала.');
        }
      }
    },
    resume() {
      for (const task of tasks.all()) {
        const run = records[task.id];
        if (!run || !active(task, run)) continue;
        for (const row of task.ports) if (row.check?.state === 'running') savePort(task, { ...row, check: { ...row.check, state: 'interrupted' } });
        launch(task, run, false);
      }
    },
    canMarkDone: (task) => assertReady(task, records[task.id], { refresh: true }),
    async managedWorktree(cwd) {
      const { tree } = await gitIdentity(cwd).catch(() => ({ tree: cwd }));
      return tasks.all().find((task) => (managedDelivery(task) || records[task.id]) &&
        (task.ports.some((row) => row.cwd && samePath(row.cwd, tree)) ||
         (sessions.find(task.assigneeSessionId)?.cwd && samePath(sessions.find(task.assigneeSessionId).cwd, tree)) ||
         task.worktrees?.some((entry) => samePath(entry.path, tree))));
    },
    async pull(task, { cwd, base: target, title, body, expectedHead, observe = false, automatic = false }) {
      const run = records[task.id];
      const source = run?.sources.find((entry) => {
        const row = rowFor(task, entry, target);
        return row?.cwd && samePath(row.cwd, cwd);
      });
      if (!source || !active(task, run) || !run.targets.includes(target)) fail('Нет принятой ревизии для этой цели');
      if (!required(run, target)) fail('Подтвердите создание PR для целевой ветки в плане задачи');
      const row = rowFor(task, source, target);
      if (!observe && expectedHead !== row.head) fail('Откройте создание PR для текущего проверенного HEAD');
      const key = task.id + ':' + row.repoId + ':' + row.target;
      if (publishing.has(key)) fail('PR для цели уже сверяется');
      publishing.add(key);
      try {
        await assertSource(task, run, source);
        await assertChecked(row);
        if (!prEnabled(config, mcp)) fail('Настройте SourceControl для публикации PR');
        if (!observe) await assertReady(task, run, { checksOnly: true });
        const remote = await configuredOrigin(cwd);
        if (!remote.project || !remote.repository) fail('В origin нет подтверждаемого репозитория SourceControl');
        const prior = row.pull ?? [...task.ports].reverse().find((entry) => entry.repoId === row.repoId && entry.target === target &&
          entry.branch === row.branch && (entry.pull?.url || entry.pull?.index || ['pending', 'unknown'].includes(entry.pull?.state)))?.pull;
        const provider = config.integrations.pr.server;
        if (prior?.repo && (prior.repo !== remote.repo || prior.origin !== remote.origin || prior.provider !== provider)) {
          fail('origin или SourceControl отличается от сохранённого PR');
        }
        let ref = prior;
        if (!ref?.index && !ref?.url) {
          if (!config.integrations.pr.listTool) fail('Настройте поиск существующих PR в SourceControl');
          const url = await findOpenPr({ config, mcp, ...remote, branch: row.branch, base: target });
          if (url) ref = { url, state: 'open' };
          else {
            const existing = (await repoPulls({ config, mcp, ...remote, state: 'all' })).filter((pull) =>
              pull.head?.name === row.branch && pull.base?.name === target);
            if (existing.length > 1) fail('SourceControl вернул несколько PR для этой пары веток');
            if (existing.length) ref = { index: existing[0].index, url: existing[0].html_url, state: existing[0].state };
          }
        }
        let result;
        let refs;
        if (!observe && !['pending', 'unknown', 'merged', 'declined'].includes(ref?.state) && !row.alreadyPresent) {
          refs = await remoteRefs(row);
          if (refs.base !== (row.targetBase ?? row.base)) fail('База цели в origin изменилась');
          const push = ['checked-target-push', remote.origin, row.branch];
          if (refs.head === row.head) reconcileMutation(config, push);
          if (refs.head !== row.head && automatic) {
            if (refs.head && (refs.head !== prior?.head || !await isAncestor(cwd, refs.head, row.head))) fail('Удалённая ветка содержит неподтверждённые коммиты');
            if (refs.head && prior?.index) {
              const previous = await readPullRequest({ config, mcp, ...remote, index: prior.index });
              if (previous.state !== 'open' || pullRepo(previous)?.toLowerCase() !== remote.repo.toLowerCase() ||
                  previous.head?.name !== row.branch || previous.base?.name !== target) fail('Существующий PR больше не открыт для этой пары веток');
            }
            await assertReady(task, run, { checksOnly: true });
            const pushUrl = (await git(cwd, ['remote', 'get-url', '--push', '--all', 'origin'])).stdout.trim();
            if (await originUrl(cwd) !== remote.origin || pushUrl !== remote.origin) fail('URL отправки отличается от проверенного origin');
            refs = await runMutation(config, push, async () => {
              await git(cwd, ['push', '--porcelain', 'origin', row.head + ':refs/heads/' + row.branch],
                { timeoutSec: config.git?.networkTimeoutSec ?? 120 });
              const verified = await remoteRefs(row);
              if (!exactRemote(row, verified)) fail('Origin не подтвердил отправленный HEAD и базу цели');
              return verified;
            });
          }
        }
        if (!ref?.index && !ref?.url) {
          if (observe || ['pending', 'unknown'].includes(prior?.state)) fail('Исход создания PR неизвестен. Требуется сверка в SourceControl.');
          if (row.alreadyPresent) fail('Изменения уже в целевой ветке. Для нового PR нет diff.');
          if (!exactRemote(row, refs ?? await remoteRefs(row))) {
            fail('Сначала отправьте проверенный HEAD в origin и обновите сведения о целевой базе.');
          }
          await assertReady(task, run, { checksOnly: true });
          if (!exactRemote(row, await remoteRefs(row)) || await originUrl(cwd) !== remote.origin) fail('Origin изменился перед созданием PR');
          if (!active(task, run)) fail('Приёмка задачи изменилась');
          publishProof(task, source, row, { repo: remote.repo, origin: remote.origin, provider, state: 'pending', head: row.head, base: target });
          try {
            result = await createPullRequest({ config, mcp, cwd, branch: row.branch, base: target, title, body, ...remote });
          } catch (error) {
            publishProof(task, source, row, { state: error.status === 400 ? 'failed' : 'unknown' });
            throw error;
          }
          ref = result;
        }
        const proof = await observePr(task, source, row, remote, ref);
        await finish(task, run);
        return { ...proof, existing: result?.existing ?? !result };
      } finally { publishing.delete(key); }
    },
  };
  return delivery;
}
