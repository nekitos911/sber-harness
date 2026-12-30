import { createHash, randomUUID } from 'node:crypto';
import { git, isAncestor, remoteInfo, startPoint, status } from './git.js';
import { gitIdentity } from './work-routing.js';
import { samePath } from './workspace-paths.js';
import { candidateEvidence, makeEvidenceProbe, outcomeOfProbes } from './orchestration-evidence.js';
import { runCheck } from './checks.js';
import { TESTS_REQUIRED, testCommand } from './check-policy.js';
import { assertPrBranches, createPullRequest, findOpenPr, prEnabled, readPullRequest, repoPulls } from './integrations/pr.js';
import { mutationReceipt, reconcileMutation, runMutation } from './integrations/mutations.js';
import { managedDelivery } from './tasks.js';
import { optionalChecks, publicationScope } from './project-settings.js';
const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
const digest = (command) => createHash('sha256').update(command).digest('hex');
const refHead = async (cwd, ref) => (await git(cwd, ['rev-parse', '--verify', ref + '^{commit}'])).stdout.trim();
const sameRow = (a, b) => a.repoId === b.repoId && a.target === b.target && a.fingerprint === b.fingerprint;
const acceptedPr = (pr, row) => (pr?.state === 'open' || pr?.state === 'merged') &&
  pr.head === row.head && pr.base === row.target && pr.repoId === row.repoId;
const infrastructure = ({ code, timedOut }) => timedOut || code == null || [126, 127, 9009].includes(code);

export function createTaskDelivery({ config, mcp, store, tasks, sessions, checkFor, recordCheck, capture, port, savePort, prefill, approved, complete,
  verificationPolicy, dispatchRepair, dispatchVerifier, commitRepair, reportSourceRepair }) {
  const records = store.db.targetDeliveries ||= {};
  const running = new Map(), starting = new Map(), finishing = new Set(), publishing = new Set(), settling = new Set();
  let activeUpdates = 0;
  async function trackUpdate(run) {
    activeUpdates++;
    try { return await run(); }
    finally { activeUpdates--; }
  }
  const selectionOf = (task) => JSON.stringify([task.workspaceId, task.branch, task.targets, task.publishTargets ?? [],
    task.description, task.sourceSnapshot?.digest ?? null]);
  const active = (task, run) => !run.sourceRepair && records[task.id] === run && tasks.find(task.id) === task &&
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
      row.baseRef ?? startPoint(row.cwd, row.target, true, config.git?.autoFetch), status(row.cwd, config.git?.excludeFromCommit),
    ]);
    if (tree.repo !== row.repoId || !samePath(tree.tree, row.cwd) || snapshot.head !== row.head ||
        st.branch !== row.branch || st.files.some((f) => !f.service) || !refs ||
        await refHead(row.cwd, refs) !== (row.targetBase ?? row.base)) {
      fail('Рабочее дерево, ветка или база цели изменились');
    }
    return snapshot;
  }
  const liveCheck = (task, run, row) => {
    const command = checkFor(row.workspaceId);
    if (row.check?.state !== 'passed' || row.check.head !== row.head) return false;
    if (row.check.method === 'observations') {
      const policy = verificationPolicy(task, run, row);
      return !!policy?.key && row.check.policy === policy.key && (!command || row.check.commandDigest === digest(command));
    }
    return !!command && row.check.commandDigest === digest(command) && !verificationPolicy(task, run, row)?.reviewRequired;
  };
  function latestCheckBlocks(row) {
    if (!store.db.publicationChecks) return false;
    const scope = publicationScope(store.db, row.cwd);
    const latest = scope && store.db.publicationChecks[scope.key]?.required;
    // The verifier can spend time reading Git objects after its evidence was
    // collected. Finishing that read cannot supersede a newer failed check.
    const observed = row.check.method === 'observations' && row.verifier?.head === row.head &&
      row.verifier?.policy === row.check.policy && row.verifier?.state === 'passed';
    const since = observed ? row.verifier.at : row.check.at;
    return latest && latest.assignment === scope.assignment && latest.at >= (since ?? 0) &&
      (latest.state !== 'passed' || !latest.ok || latest.timedOut || latest.head !== row.head ||
       latest.fingerprint !== row.check.fingerprint ||
       (row.check.commandDigest && latest.commandDigest !== row.check.commandDigest));
  }
  function assertLatestCheck(row) {
    if (latestCheckBlocks(row)) fail('Последняя обязательная проверка цели не пройдена. Повторите проверку.');
  }
  async function assertCheckedSnapshot(task, run, row) {
    if (!liveCheck(task, run, row) || (await localState(row)).fingerprint !== row.check.fingerprint) fail('Нет актуальной проверки точного HEAD цели');
  }
  async function assertChecked(task, run, row) {
    await assertCheckedSnapshot(task, run, row);
    assertLatestCheck(row);
  }
  async function queueRepair(task, run, source, row, retry) {
    if (row.primary || row.check?.failure !== 'unclassified' || row.repair?.state === 'source') return;
    await assertSource(task, run, source);
    await localState(row);
    let repair = row.repair;
    if (!(repair?.head === row.head && repair.state === 'pending' &&
        !(retry && ['completed', 'cancelled'].includes(sessions.readDelivery(repair.worker, repair.id)?.receipt?.state)))) {
      if (repair?.head === row.head && !retry) return;
      const round = (repair?.round ?? 0) + 1;
      if (round >= (config.checks?.maxRounds ?? 2)) return;
      repair = { id: randomUUID(), head: row.head, round, state: 'pending', worker: repair?.worker ?? row.portWorkerId ?? null };
      savePort(task, { ...row, repair });
    }
    await dispatchRepair(task, run, row, repair, (sid) => {
      const current = rowFor(task, source, row.target);
      if (!active(task, run) || current?.repair?.id !== repair.id) fail('Попытка доработки цели изменилась');
      savePort(task, { ...current, repair: { ...repair, worker: sid } });
    });
  }
  async function queueVerifier(task, run, source, row, policy, retry, command = null) {
    if (!policy?.key) return false;
    const snapshot = await localState(row);
    if (row.primary && policy.sourceProof && !command) {
      savePort(task, { ...row, check: { state: 'passed', method: 'observations', head: row.head,
        fingerprint: snapshot.fingerprint, policy: policy.key, at: Date.now() } });
      return true;
    }
    let attempt = row.verifier;
    if (attempt?.head !== row.head || attempt.policy !== policy.key || attempt.command !== command || (retry && attempt.state !== 'pending')) {
      attempt = { id: randomUUID(), head: row.head, fingerprint: snapshot.fingerprint, policy: policy.key, state: 'pending', command, at: Date.now() };
      savePort(task, { ...row, verifier: attempt, check: { ...row.check, state: 'awaiting', head: row.head, reason: 'Ожидается доказательство проверяющего на точном снимке цели.' } });
    }
    if (attempt.state !== 'pending') return false;
    await dispatchVerifier(task, run, row, attempt, policy, (sid) => {
      const current = rowFor(task, source, row.target);
      if (!active(task, run) || current?.verifier?.id !== attempt.id) fail('Проверяющая попытка изменилась');
      savePort(task, { ...current, verifier: { ...attempt, worker: sid } });
    });
    return false;
  }
  async function checkTarget(task, run, source, row, retry) {
    if (!row || row.status !== 'clean') return false;
    const command = checkFor(row.workspaceId);
    if (liveCheck(task, run, row)) {
      if (!latestCheckBlocks(row)) {
        try {
          await assertCheckedSnapshot(task, run, row);
        } catch (error) {
          savePort(task, { ...row, check: { ...row.check, state: 'stale', reason: error.message } });
          return false;
        }
        if (!latestCheckBlocks(row)) return true;
      }
      if (!retry || !command) return false;
    }
    const policy = verificationPolicy(task, run, row);
    if (sessions.skipTests?.(sessions.find(run.owner)) && testCommand(command, row.cwd)) {
      savePort(task, { ...row, check: { state: 'awaiting', head: row.head, reason: TESTS_REQUIRED } });
      return false;
    }
    if (row.repair?.state === 'pending') {
      await queueRepair(task, run, source, row, retry);
      return false;
    }
    if (!command) {
      if (policy?.key) return queueVerifier(task, run, source, row, policy, retry);
      savePort(task, { ...row, check: { state: 'awaiting', head: row.head,
        reason: policy?.reason ?? 'Настройте «Проверку перед готово» для проекта и повторите проверку.' } });
      return false;
    }
    if (row.verifier?.command === command && row.verifier.head === row.head && policy?.reviewRequired) {
      return queueVerifier(task, run, source, row, policy, retry, command);
    }
    if (!retry && row.check && ['interrupted', 'failed'].includes(row.check.state) && row.check.commandDigest === digest(command)) {
      await queueRepair(task, run, source, row, false);
      return false;
    }
    const check = { state: 'running', command, commandDigest: digest(command), head: row.head };
    savePort(task, { ...row, check });
    store.commitDb?.();
    const valid = () => active(task, run) && rowFor(task, source, row.target)?.check === check;
    try {
      const owner = sessions.find(run.owner);
      const outcome = await sessions.integrationExecution(owner, 'delivery-check:' + task.id + ':' + source.repoId + ':' + row.target, valid, async () => {
        await assertSource(task, run, source);
        const before = await localState(row);
        const result = await runCheck({ cwd: row.cwd, command, skipTests: sessions.skipTests?.(owner), timeoutMs: (config.checks?.timeoutMin ?? 15) * 60000 });
        if (result.skipped) fail(TESTS_REQUIRED);
        const after = await localState(row);
        await assertSource(task, run, source);
        if (after.fingerprint !== before.fingerprint || checkFor(row.workspaceId) !== command) fail('Снимок или команда изменились во время проверки');
        return { ...result, fingerprint: before.fingerprint };
      });
      if (!valid()) return false;
      const failure = outcome.ok ? null : infrastructure(outcome) ? 'infrastructure' : 'unclassified';
      const observed = { ...check, ...outcome, failure, state: outcome.ok ? 'passed' : 'failed', at: Date.now() };
      const current = savePort(task, { ...rowFor(task, source, row.target), check: observed });
      recordCheck?.(row.workspaceId, { cwd: row.cwd, command, scope: 'worktree', ...observed });
      if (!outcome.ok) await queueRepair(task, run, source, current, retry);
      if (outcome.ok && policy?.reviewRequired) {
        if (policy.key) return queueVerifier(task, run, source, current, policy, retry, command);
        savePort(task, { ...current, check: { ...observed, state: 'awaiting', reason: policy.reason } });
        return false;
      }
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
  async function observePr(task, run, source, row, remote, ref) {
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
    await sourceState(source);
    await assertChecked(task, run, row);
    const proof = { head, base: row.target, state: pull.state, url: pull.html_url || ref.url, index,
      repo: remote.repo, origin: remote.origin, repoId: row.repoId, provider, reason: null };
    publishProof(task, source, row, proof);
    if (!acceptedPr(proof, row)) fail('PR закрыт без слияния');
    return proof;
  }
  async function assertReady(task, run, { refresh = false, checksOnly = false, inspect = false } = {}) {
    if (!run || !active(task, run) || !run.sources.length) fail('Оригинал ожидает актуальной проверки и приёмки');
    const checked = [];
    for (const source of run.sources) {
      if (inspect) await sourceState(source);
      else await assertSource(task, run, source);
      for (const target of run.targets) {
        const row = rowFor(task, source, target);
        if (row?.status !== 'clean') fail('Ожидается перенос в ' + target);
        await assertChecked(task, run, row);
        checked.push({ source, target, row });
        if (checksOnly || !required(run, target)) continue;
        if (refresh && row.pull?.index) {
          const remote = await configuredOrigin(row.cwd);
          if (remote.repo !== row.pull.repo || remote.origin !== row.pull.origin || row.pull.provider !== config.integrations.pr.server) {
            fail('origin или SourceControl цели изменился');
          }
          await observePr(task, run, source, row, remote, row.pull);
        } else if (!acceptedPr(row.pull, row)) fail('Ожидается подтверждённый PR в ' + target);
      }
    }
    for (const { source, target, row } of checked) {
      const current = rowFor(task, source, target);
      if (current?.check !== row.check || current.head !== row.head || current.status !== 'clean' || !liveCheck(task, run, current)) {
        fail('Проверка цели изменилась во время приёмки');
      }
      assertLatestCheck(current);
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
                await assertChecked(task, run, rowFor(task, source, primary));
                return port(task, target, { manifest: source.manifest }, sessions.find(run.owner));
              }, { heavy: false });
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
  function assigned(actor, id, key, closed = false) {
    const task = actor.taskId && tasks.find(actor.taskId);
    const run = task && records[task.id];
    if (!run || !active(task, run) || actor.archived || !closed && (actor.stopping || actor.status === 'stopped')) fail('Нет активной попытки цели');
    for (const source of run.sources) {
      for (const target of run.targets) {
        const row = rowFor(task, source, target);
        const attempt = row?.[key];
        if (attempt?.id === id && attempt.worker === actor.id && attempt.head === row.head && samePath(actor.cwd, row.cwd)) {
          return { task, run, source, row, attempt };
        }
      }
    }
    fail('Попытка принадлежит другому исполнителю или цели');
  }
  function patchAttempt({ task, run, source, row, attempt }, key, patch, changes) {
    const current = rowFor(task, source, row.target);
    if (!active(task, run) || current?.[key]?.id !== attempt.id || current.head !== row.head) fail('Попытка цели изменилась');
    return savePort(task, { ...current, ...changes, [key]: { ...current[key], ...patch } });
  }
  const delivery = {
    hasUpdateActivity: () => activeUpdates > 0 || running.size > 0 || starting.size > 0 ||
      finishing.size > 0 || publishing.size > 0 || settling.size > 0,
    start(task, worker, evidence, completion) {
      if (starting.has(task.id)) return starting.get(task.id);
      const start = (async () => {
        const selection = selectionOf(task);
        const sources = await Promise.all(evidence.map(item => trackUpdate(async () => {
          const workspaceId = item.workspaceId ?? task.worktrees?.find((tree) => samePath(tree.path, item.cwd))?.workspaceId ?? worker.workspaceId ?? task.workspaceId;
          const manifest = await capture(task, { workspaceId, cwd: item.cwd, evidence: item });
          const identity = await gitIdentity(item.cwd);
          return { manifest, repoId: manifest.repoId ?? identity.repo, fingerprint: manifest.fingerprint,
            workspaceId: manifest.workspaceId ?? workspaceId, cwd: item.cwd, head: item.head, evidence: item.fingerprint };
        })));
        if (!sources.length) fail('Нет принятых рабочих деревьев оригинала');
        const run = { owner: worker.id, targets: [...task.targets], publishTargets: [...(task.publishTargets ?? [])], selection, sources, completion };
        if (task.assigneeSessionId !== worker.id) fail('Сессия больше не владеет задачей');
        const existing = records[task.id];
        if (existing?.sourceRepair && existing.sources.some((prior) => sources.some((next) => next.repoId === prior.repoId && next.head === prior.head) &&
            prior.repoId === existing.sourceRepair.repoId)) fail('Общий дефект ожидает проверенного исправления в оригинале');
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
          const ref = await startPoint(source.cwd, target, true, config.git?.autoFetch);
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
      if (current) void trackUpdate(() => current.finally(() => active(task, run) && launch(task, run, false)));
      else launch(task, run, false);
    },
    async repairReport(actor, args) {
      const previous = tasks.find(actor.taskId)?.ports.findLast((row) => row.repair?.id === args.repairId && row.repair?.worker === actor.id)?.repair;
      if (previous && ['applied', 'source', 'infrastructure', 'failed'].includes(previous.state)) {
        return { ok: true, duplicate: true, state: previous.state };
      }
      const context = assigned(actor, args.repairId, 'repair');
      const { task, run, source, row, attempt } = context;
      if (attempt.state !== 'pending' || settling.has(attempt.id)) return { ok: true, duplicate: true, state: attempt.state };
      const receipt = sessions.readDelivery(actor.id, attempt.id)?.receipt;
      if (!actor.turnCount || !receipt || ['queued', 'cancelled', 'unknown_delivery'].includes(receipt.state)) fail('Доработка цели ещё не началась');
      const scope = args.repairScope;
      if (!['target', 'source', 'infrastructure'].includes(scope)) fail('Укажите область дефекта: target, source или infrastructure');
      settling.add(attempt.id);
      try {
        await assertSource(task, run, source);
        const valid = () => assigned(actor, attempt.id, 'repair').attempt.state === 'pending';
        if (scope === 'target' && args.status === 'done') {
          const result = await commitRepair(task, run, row, valid, (head) => patchAttempt(context, 'repair',
            { state: 'applied', resultHead: head, summary: args.summary }, { head, check: null, verifier: null, alreadyPresent: false }));
          if (!result) fail('Нет подтверждённых изменений для исправления цели');
          delivery.portSettled(task);
          return { ok: true, state: 'targets_pending' };
        }
        if (scope !== 'target') await localState(row);
        patchAttempt(context, 'repair', { state: scope === 'target' ? 'failed' : scope, summary: args.summary },
          scope === 'infrastructure' ? { check: { ...row.check, failure: 'infrastructure' } } : {});
        if (scope === 'source') {
          invalidate(task, run, 'Исполнитель цели подтвердил общий дефект. Нужна повторная приёмка оригинала.');
          run.sourceRepair = { id: 'source-' + attempt.id, target: row.target, repoId: row.repoId, head: row.head, summary: args.summary };
          store.commitDb?.();
          reportSourceRepair(task, run, row);
        }
        return { ok: true, state: scope === 'target' ? 'failed' : scope };
      } finally { settling.delete(attempt.id); }
    },
    expect(actor, args) {
      const context = assigned(actor, args.id, 'verifier');
      const { task, run, row, attempt } = context;
      const policy = verificationPolicy(task, run, row);
      const requirement = policy?.requirements.find((item) => item.id === args.requirementId);
      if (attempt.state !== 'pending' || attempt.policy !== policy?.key || !requirement) fail('Нет актуального критерия для этой цели');
      if (!/^(?:read_file|run_shell_command|shell|exec)$/i.test(args.tool) ||
          /(?:openspec[\/]|\bopenspec(?:\.cmd)?\s+validate\b)/i.test(JSON.stringify(args.input))) fail('Требуется наблюдение реализации в рабочем дереве цели');
      const probe = makeEvidenceProbe(args, requirement.key, actor, sessions.messages(actor.id), row.cwd);
      if (!probe?.lease) fail('Укажите точный вызов и проверяемое значение требования');
      const probes = attempt.probes ?? {};
      if (Object.keys(probes).length >= 120 && !probes[probe.key]) fail('Слишком много наблюдений в попытке');
      patchAttempt(context, 'verifier', { probes: { ...probes, [probe.key]: probe } });
      return { id: probe.key, requirementId: probe.requirementId };
    },
    async verify(actor, args) {
      const context = assigned(actor, args.id, 'verifier');
      const { task, run, source, row, attempt } = context;
      if (attempt.state !== 'pending') return { ok: true, duplicate: true, outcome: attempt.state };
      if (settling.has(attempt.id)) fail('Результат попытки уже сверяется');
      settling.add(attempt.id);
      try {
        const policy = verificationPolicy(task, run, row);
        const command = checkFor(row.workspaceId) ?? null;
        if (!actor.mcpLease?.id || attempt.policy !== policy?.key || command !== attempt.command) fail('Политика проверки цели изменилась');
        if (policy.reviewRequired) {
          const writer = sessions.find(row.repair?.worker ?? run.owner);
          if (!actor.readOnly || actor.role !== 'reviewer' || actor.id === writer?.id || !actor.externalSessionId ||
              (actor.agent === writer?.agent && actor.externalSessionId === writer.externalSessionId) ||
              (policy.native && !actor.cliModel)) fail('Нет независимого проверяющего для снимка доработки');
        }
        await assertSource(task, run, source);
        if ((await localState(row)).fingerprint !== attempt.fingerprint) fail('Снимок цели изменился');
        const observations = outcomeOfProbes({ ...attempt, candidate: { cwd: row.cwd } }, actor, sessions.messages(actor.id));
        const evidence = policy.requirements.map(({ id }) => {
          const ids = args.items.find((item) => item?.id === id)?.evidence;
          return observations.find((item) => item.requirementId === id && item.state === 'passed' && Array.isArray(ids) && ids.includes(item.observation));
        });
        const passed = args.outcome === 'passed' && !args.findings?.length && evidence.every(Boolean) &&
          !observations.some((item) => ['failed', 'unavailable'].includes(item.state));
        patchAttempt(context, 'verifier', { state: passed ? 'passed' : 'failed' }, { check: {
          ...row.check, state: passed ? 'passed' : 'awaiting', method: 'observations', head: row.head, fingerprint: attempt.fingerprint,
          policy: policy.key, at: Date.now(), evidence: passed ? evidence.map(({ requirementId, observation }) => ({ requirementId, observation })) : [],
          reason: passed ? null : 'Проверяющий не представил свежие доказательства для всех требований цели.',
        } });
        delivery.portSettled(task);
        return { ok: true, outcome: passed ? 'passed' : 'failed' };
      } finally { settling.delete(attempt.id); }
    },
    helperEnded(actor, key) {
      const id = actor[key === 'repair' ? 'targetRepair' : 'workflowVerifier']?.id;
      try {
        const context = assigned(actor, id, key, true);
        if (context.attempt.state === 'pending' && !settling.has(id)) patchAttempt(context, key, { state: 'interrupted' });
      } catch { /* an obsolete or stopped attempt never grants completion */ }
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
        if (!run) continue;
        if (run.sourceRepair) {
          const source = run.sources.find((item) => item.repoId === run.sourceRepair.repoId);
          const row = source && rowFor(task, source, run.sourceRepair.target);
          if (row && task.assigneeSessionId === run.owner && selectionOf(task) === run.selection) reportSourceRepair(task, run, row);
          continue;
        }
        if (!active(task, run)) continue;
        for (const row of task.ports) if (row.check?.state === 'running') savePort(task, { ...row, check: { ...row.check, state: 'interrupted' } });
        launch(task, run, false);
      }
    },
    canMarkDone: (task) => trackUpdate(() => assertReady(task, records[task.id], { refresh: true })),
    canPush: (task, cwd, branch, head, inspect = false) => trackUpdate(async () => {
      const run = records[task.id];
      await assertReady(task, run, { checksOnly: true, inspect });
      const matched = run.sources.some(source => run.targets.some(target => {
        const row = rowFor(task, source, target);
        return row?.cwd && samePath(row.cwd, cwd) && row.branch === branch && row.head === head;
      }));
      if (!matched) fail('Ветка и HEAD не соответствуют проверенной цели задачи');
    }),
    managedWorktree: (cwd) => trackUpdate(async () => {
      const { tree } = await gitIdentity(cwd).catch(() => ({ tree: cwd }));
      return tasks.all().find((task) => (managedDelivery(task) || records[task.id]) &&
        (task.ports.some((row) => row.cwd && samePath(row.cwd, tree)) ||
         (sessions.find(task.assigneeSessionId)?.cwd && samePath(sessions.find(task.assigneeSessionId).cwd, tree)) ||
         task.worktrees?.some((entry) => samePath(entry.path, tree))));
    }),
    updateExisting: (task, targets) => trackUpdate(async () => {
      const run = records[task.id];
      await assertReady(task, run, { checksOnly: true });
      const results = [];
      for (const source of run.sources) for (const target of targets) {
        const row = rowFor(task, source, target);
        if (!row?.cwd) fail('Нет проверенной ветки для обновления PR в ' + target);
        results.push(await delivery.pull(task, { cwd: row.cwd, base: target, expectedHead: row.head, automatic: true, updateOnly: true }));
      }
      return results;
    }),
    async pull(task, { cwd, base: target, title, body, expectedHead, observe = false, automatic = false, updateOnly = false }) {
      const run = records[task.id];
      const source = run?.sources.find((entry) => {
        const row = rowFor(task, entry, target);
        return row?.cwd && samePath(row.cwd, cwd);
      });
      if (!source || !active(task, run) || !run.targets.includes(target)) fail('Нет принятой ревизии для этой цели');
      if (!updateOnly && !required(run, target)) fail('Подтвердите создание PR для целевой ветки в плане задачи');
      const row = rowFor(task, source, target);
      if (!observe) assertPrBranches(row.branch, target);
      if (!observe && expectedHead !== row.head) fail('Откройте создание PR для текущего проверенного HEAD');
      if (automatic && store.db.publicationChecks && optionalChecks(store.db, publicationScope(store.db, cwd)).length) {
        fail('Нет успешного результата добровольной проверки. Повторите проверку или подтвердите публикацию вручную.');
      }
      const key = task.id + ':' + row.repoId + ':' + row.target;
      if (publishing.has(key)) fail('PR для цели уже сверяется');
      publishing.add(key);
      try {
        await assertSource(task, run, source);
        await assertChecked(task, run, row);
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
        let updateHead;
        const push = ['checked-target-push', remote.origin, row.branch];
        if (observe && !row.alreadyPresent && mutationReceipt(config, push)) {
          refs = await remoteRefs(row);
          if (exactRemote(row, refs)) reconcileMutation(config, push);
        }
        if (updateOnly) {
          const index = ref?.index ?? prIndex(ref?.url);
          if (!index) fail('Нет существующего PR в ' + target);
          const existing = await readPullRequest({ config, mcp, ...remote, index });
          if (existing.state !== 'open' || pullRepo(existing)?.toLowerCase() !== remote.repo.toLowerCase() ||
              existing.head?.name !== row.branch || existing.base?.name !== target) fail('Нет открытого PR для этой пары веток');
          refs = await remoteRefs(row);
          const observedHead = existing.head?.sha ?? existing.head?.commit?.sha ?? existing.head?.commit?.id ?? existing.head?.commit?.hash ?? existing.head?.commit_id;
          updateHead = observedHead ?? (refs.head === row.head ? row.head : prior?.head);
          if (!refs.head || refs.head !== updateHead) fail('Не подтверждён текущий HEAD существующего PR');
          ref = { index, url: existing.html_url ?? ref.url, state: 'open' };
        }
        if (!observe && !['pending', 'unknown', 'merged', 'declined'].includes(ref?.state) && !row.alreadyPresent) {
          refs ??= await remoteRefs(row);
          if (refs.base !== (row.targetBase ?? row.base)) fail('База цели в origin изменилась');
          if (refs.head === row.head) reconcileMutation(config, push);
          if (refs.head !== row.head && automatic) {
            if (refs.head && (refs.head !== (updateHead ?? prior?.head) || !await isAncestor(cwd, refs.head, row.head))) fail('Удалённая ветка содержит неподтверждённые коммиты');
            const existingIndex = updateOnly ? ref.index : prior?.index;
            if (refs.head && existingIndex) {
              const previous = await readPullRequest({ config, mcp, ...remote, index: existingIndex });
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
          if (updateOnly) fail('Нет существующего PR в ' + target);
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
        const proof = await observePr(task, run, source, row, remote, ref);
        await finish(task, run);
        return { ...proof, existing: result?.existing ?? !result };
      } finally { publishing.delete(key); }
    },
  };
  return delivery;
}
