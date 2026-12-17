import { samePath } from './workspace-paths.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as git from './git.js';
import { jobStep } from './jobs.js';
import { candidateEvidence, parentBaseline } from './orchestration-evidence.js';
import { gitIdentity } from './work-routing.js';
import { fail, render } from './orchestration-common.js';

export const portDigest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function createTaskPorts({ config, store, tasks, sessions, gitCfg, isActive, findWs, markWorktree, madeBy }) {
  const db = store.db;
  const portSources = db.taskPortSources ||= {};
  const portLocks = new Map();
  let activeUpdates = 0;
  async function trackUpdate(run) {
    activeUpdates++;
    try { return await run(); }
    finally { activeUpdates--; }
  }
  const portSourceKey = (task, repoId) => JSON.stringify([task.id, repoId]);
  const sourceHelp = 'Сверьте патчи и укажите полные SHA в source {anchor, head, commits} через POST /api/tasks/:id/port.';
  const portError = (reason) => fail(409, `${reason} ${sourceHelp}`);

  const savedPortSource = (task, repoId) => portSources[portSourceKey(task, repoId)];

  function rememberPortSource(task, repoId, source) {
    const key = portSourceKey(task, repoId);
    if (portSources[key]) return;
    portSources[key] = source;
    store.commitDb();
  }

  const samePort = (row, rec) => row.target === rec.target && row.repoId === rec.repoId && row.fingerprint === rec.fingerprint;

  function savePort(task, rec) {
    const current = tasks.get(task.id);
    const index = current.ports.findIndex((p) => samePort(p, rec));
    const list = [...current.ports];
    if (index < 0) {
      const legacy = rec.manifest ? list.findIndex((p) => !p.repoId && p.target === rec.target && p.branch === rec.branch && p.cwd === rec.cwd) : -1;
      if (legacy >= 0) list.splice(legacy, 1);
      list.push(rec);
    }
    else list[index] = { ...list[index], ...rec };
    tasks.update(task.id, { ports: list }, 'harness');
    store.commitDb();
    return index < 0 ? rec : list[index];
  }

  function portLocked(key, fn) {
    const queued = (portLocks.get(key) || Promise.resolve()).then(fn);
    const tail = queued.catch(() => {});
    portLocks.set(key, tail);
    return queued.finally(() => { if (portLocks.get(key) === tail) portLocks.delete(key); });
  }
  const portTargetKey = (task, repoId, target) => JSON.stringify([task.id, repoId, target]);

  async function portSource(task, { workspaceId = task.workspaceId, cwd, source } = {}) {
    const ws = findWs(workspaceId);
    if (!ws?.isGit) fail(409, 'Укажите репозиторий задачи (workspaceId)');
    const { repo: repoId } = await gitIdentity(ws.path);
    const memberTrees = (task.worktrees || []).filter((entry) => entry.workspaceId === ws.id);
    const worker = sessions.find(task.assigneeSessionId);
    const registered = await git.worktrees(ws.path);
    const pinned = savedPortSource(task, repoId);
    const savedHead = pinned?.manifest?.head;
    const recovery = savedHead && typeof source?.branch === 'string' && source.branch !== pinned.branch;
    if (savedHead) {
      const current = registered.find((w) => w.branch === pinned.branch)?.head ||
        await git.resolveCommit(ws.path, `refs/heads/${pinned.branch}`);
      if ((!current || current !== savedHead && !await git.isAncestor(ws.path, savedHead, current))) {
        const reason = `Исходный HEAD переписан после ${savedHead}. Создайте новую исходную ветку от сохранённого HEAD в том же дереве, внесите нужные правки новым коммитом и передайте source.branch вместе с проверенными SHA.`;
        for (const row of task.ports.filter((p) => p.repoId === repoId && !p.sourceStale &&
          (p.manifest?.branch === pinned.branch || p.primary && p.branch === pinned.branch))) {
          savePort(task, { ...row, status: 'blocked', sourceStale: true, reason,
            ...(row.check && { check: { ...row.check, state: 'stale', reason } }) });
        }
        if (!recovery) portError(reason);
      }
    }
    const allowed = registered.filter((entry) => entry.branch && !task.targets.includes(entry.branch) &&
      !task.ports.some((p) => !p.primary && p.cwd && samePath(p.cwd, entry.path)) &&
      (recovery && source.branch === entry.branch && samePath(pinned.cwd, entry.path) &&
          !db.tasks.some((other) => other.id !== task.id &&
            (savedPortSource(other, repoId)?.branch === entry.branch ||
              other.worktrees?.some((w) => w.branch === entry.branch && samePath(w.path, entry.path)))) ||
        pinned?.branch === entry.branch && samePath(pinned.cwd, entry.path) ||
        memberTrees.some((w) => samePath(w.path, entry.path) && w.branch === entry.branch) ||
        ws.id === task.workspaceId && entry.branch === task.branch &&
        (worker?.cwd && samePath(worker.cwd, entry.path) || !worker && samePath(ws.path, entry.path))));
    const choices = recovery ? allowed.filter((w) => w.branch === source.branch && samePath(w.path, pinned.cwd))
      : cwd ? allowed.filter((w) => samePath(w.path, cwd))
      : pinned ? allowed.filter((w) => samePath(w.path, pinned.cwd) && w.branch === pinned.branch) : allowed;
    if (choices.length !== 1) portError('Не подтверждено единственное исходное дерево основной ветки задачи.');
    const tree = choices[0];
    if ((await gitIdentity(tree.path)).repo !== repoId) portError('Исходное дерево относится к другому репозиторию.');
    if (recovery && worker?.cwd && samePath(worker.cwd, tree.path) && sessions.isRunning(worker.id)) {
      fail(409, 'Дождитесь окончания хода агента в исходном дереве перед подтверждением новой ветки.');
    }
    return { ws, repoId, cwd: tree.path, branch: tree.branch, recovery };
  }

  async function recordPortCommit(cwd, { before, branch, hash }) {
    const matches = db.tasks.filter((task) => {
      const worker = sessions.find(task.assigneeSessionId);
      return !task.targets.includes(branch) &&
        !task.ports.some((p) => !p.primary && p.cwd && samePath(p.cwd, cwd)) &&
        (task.branch === branch && worker?.cwd && samePath(worker.cwd, cwd) ||
          (task.worktrees || []).some((w) => w.branch === branch && samePath(w.path, cwd)));
    });
    if (matches.length !== 1) return;
    const task = matches[0];
    return trackUpdate(async () => {
      const identity = await gitIdentity(cwd);
      const parents = await git.commitParents(cwd, hash);
      if (parents.length !== 1 || parents[0] !== before || await git.currentBranch(cwd) !== branch) return;
      const key = portSourceKey(task, identity.repo);
      const saved = portSources[key];
      if (saved && (saved.branch !== branch || saved.primary !== task.targets[0] || !samePath(saved.cwd, identity.tree))) return;
      portSources[key] = { ...saved, branch, primary: task.targets[0], cwd: identity.tree,
        owned: { ...saved?.owned, [hash]: before } };
      store.commitDb();
    });
  }

  function capturePortManifest(task, options) {
    return portLocked(task.id, () => readPortManifest(tasks.get(task.id), options));
  }

  async function readPortManifest(task, options = {}) {
    const { ws, repoId, cwd, branch, recovery } = await portSource(task, options);
    const { evidence, source } = options;
    const snapshot = await candidateEvidence(cwd, gitCfg().excludeFromCommit);
    const head = await parentBaseline(cwd, gitCfg().excludeFromCommit);
    if (head !== snapshot.head || head !== await git.resolveCommit(cwd, `refs/heads/${branch}`) ||
      evidence && (evidence.head !== head || evidence.fingerprint !== snapshot.fingerprint)) {
      portError('Исходная ветка или проверенный снимок изменились.');
    }
    const primary = task.targets[0];
    const key = portSourceKey(task, repoId);
    const saved = portSources[key];
    if (saved && (!recovery && saved.branch !== branch || saved.primary !== primary || !samePath(saved.cwd, cwd))) {
      portError('Исходная ветка, цель или рабочее дерево изменились после фиксации манифеста.');
    }
    if (source && (source.branch !== undefined && source.branch !== branch || !git.isCommitId(source.anchor) || source.head !== head || !Array.isArray(source.commits) ||
      !source.commits.length || source.commits.length > 1024 || !source.commits.every(git.isCommitId) ||
      new Set(source.commits).size !== source.commits.length)) portError(`Некорректный список SHA или исходный HEAD изменился (${head}).`);
    const baseRef = await git.startPoint(ws.path, primary, true, config.git?.autoFetch);
    const base = baseRef && await git.resolveCommit(ws.path, baseRef);
    if (!base) portError(`Основная целевая ветка ${primary} недоступна.`);
    const anchor = saved?.anchor || source?.anchor;
    if (!anchor) {
      if (await git.isAncestor(cwd, head, base)) fail(409, `Пока нечего переносить: в ${branch} нет коммитов сверх ${primary}.`);
      const fork = (await git.git(cwd, ['merge-base', base, head], { ok: [0, 1] })).stdout.trim();
      const first = fork && (await git.git(cwd, ['rev-list', '--first-parent', '--reverse', `${fork}..${head}`])).stdout.trim().split(/\r?\n/, 1)[0];
      portError(`Нет закреплённого основания и подтверждения происхождения коммита ${first || head}.`);
    }
    if (source && source.anchor !== anchor) portError(`Исходное основание уже закреплено на ${anchor}.`);
    if (!await git.isAncestor(cwd, anchor, base) || !await git.isAncestor(cwd, anchor, head)) {
      portError(`Исходная история разошлась с основной веткой или переписана относительно ${anchor}.`);
    }
    if (saved?.manifest && !await git.isAncestor(cwd, saved.manifest.head, head)) {
      portError(`Новая исходная ветка должна сохранять проверенную историю до ${saved.manifest.head}.`);
    }
    const lineage = [];
    for (let sha = head; sha !== anchor;) {
      if (lineage.length >= 1024) portError('Между исходным основанием и HEAD более 1024 коммитов.');
      const parents = await git.commitParents(cwd, sha);
      if (parents.length !== 1) portError(`Коммит ${sha} содержит merge или не ведёт к закреплённому основанию.`);
      lineage.unshift(sha);
      sha = parents[0];
    }
    const previous = saved?.manifest?.commits || [];
    const known = new Set(saved?.manifest?.lineage || []);
    const commits = source?.commits ?? [...previous];
    if (source) {
      const selected = new Set(commits);
      if (JSON.stringify(lineage.filter((sha) => selected.has(sha))) !== JSON.stringify(commits)) {
        portError('Указанный список содержит чужой SHA или нарушает порядок исходных коммитов.');
      }
      if (previous.some((sha, i) => commits[i] !== sha)) portError('Новый список должен сохранять ранее подтверждённые SHA и их порядок.');
    } else {
      for (let i = 0; i < lineage.length; i++) {
        const sha = lineage[i];
        if (known.has(sha)) continue;
        if (saved?.owned?.[sha] !== (lineage[i - 1] || anchor)) portError(`Не подтверждено происхождение коммита ${sha} в ${branch}.`);
        commits.push(sha);
      }
    }
    if (!commits.length) fail(409, `Пока нечего переносить: в ${branch} нет ${lineage.length ? 'подтверждённых ' : ''}коммитов сверх ${primary}.`);
    if (await parentBaseline(cwd, gitCfg().excludeFromCommit) !== head ||
      await git.currentBranch(cwd) !== branch) portError('Исходный снимок изменился при проверке.');
    const manifest = { workspaceId: ws.id, repoId, cwd, branch, primary, anchor, head, snapshot: snapshot.fingerprint, commits, lineage };
    manifest.fingerprint = portDigest([repoId, branch, primary, anchor, head, snapshot.fingerprint, commits]);
    portSources[key] = { ...portSources[key], branch, primary, cwd, anchor, manifest };
    if (recovery) {
      const worktrees = (task.worktrees || []).map((w) => samePath(w.path, cwd) ? { ...w, branch } : w);
      const patch = task.workspaceId === ws.id && task.branch === saved.branch ? { branch, worktrees } : { worktrees };
      tasks.update(task.id, patch, 'harness');
      const worker = sessions.find(task.assigneeSessionId);
      if (worker?.cwd && samePath(worker.cwd, cwd)) sessions.update(worker.id, { branch });
    }
    store.commitDb();
    return manifest;
  }

  async function assertPortSource(task, manifest) {
    const pinned = savedPortSource(task, manifest.repoId)?.manifest;
    const { branch, cwd, repoId } = await portSource(task, manifest);
    if (pinned?.fingerprint !== manifest.fingerprint || repoId !== manifest.repoId || branch !== manifest.branch ||
      await parentBaseline(cwd, gitCfg().excludeFromCommit) !== manifest.head ||
      await git.resolveCommit(cwd, `refs/heads/${branch}`) !== manifest.head) {
      portError('Исходный HEAD, снимок или список коммитов изменились после постановки переноса.');
    }
  }

  async function portCheckout(rec) {
    const { repo, tree } = await gitIdentity(rec.cwd);
    const head = await git.resolveCommit(rec.cwd, 'HEAD');
    if (repo !== rec.repoId || !samePath(tree, fs.realpathSync(rec.cwd)) || await git.currentBranch(rec.cwd) !== rec.branch ||
      head !== await git.resolveCommit(rec.cwd, `refs/heads/${rec.branch}`)) {
      fail(409, `Подменено рабочее дерево переноса ${rec.cwd} или ветка ${rec.branch}.`);
    }
    return head;
  }

  async function assertCleanPort(rec) {
    await git.assertPortIdle(rec.cwd);
    if (await portCheckout(rec) !== rec.head || await parentBaseline(rec.cwd) !== rec.head) {
      fail(409, `Результат изменился в ${rec.cwd}.`);
    }
  }

  function assertTarget(task, rec) {
    if (!task.targets.slice(1).includes(rec.target)) fail(409, `Цель ${rec.target} удалена из задачи.`);
    return git.resolveCommit(rec.cwd, rec.baseRef).then((head) => {
      if (head !== rec.base) fail(409, `Цель ${rec.target} изменилась после ${rec.base}. Сверьте целевую ветку и перенесённые коммиты.`);
    });
  }

  async function finishPortPick(rec, head, { audit = false } = {}) {
    const { source, expectedTree } = rec.pending;
    if (!expectedTree || (await git.commitParents(rec.cwd, head)).join() !== rec.head ||
      await git.commitTree(rec.cwd, head) !== expectedTree ||
      !(await git.commitMessage(rec.cwd, head)).endsWith(`(cherry picked from commit ${source})`) ||
      !audit && await parentBaseline(rec.cwd) !== head) {
      fail(409, `Не подтверждён результат cherry-pick ${source}: ожидался потомок ${rec.head}, получен ${head}. Проверьте ${rec.cwd}.`);
    }
    return { ...rec, head, pending: null, mapping: [...rec.mapping, { source, picked: head }] };
  }

  async function continueTransfer(task, rec, caller, { resolve = false, agent } = {}) {
    const { cwd, manifest } = rec;
    await assertTarget(task, rec);
    await assertPortSource(task, manifest);
    let head = await portCheckout(rec);
    if (head !== rec.head) {
      if (!rec.pending || await git.resolveCommit(cwd, 'CHERRY_PICK_HEAD')) fail(409, `HEAD ветки ${rec.branch} изменился: ${rec.head} → ${head}.`);
      rec = savePort(task, await finishPortPick(rec, head));
    }
    while (rec.mapping.length < manifest.commits.length) {
      const source = manifest.commits[rec.mapping.length];
      if (await git.resolveCommit(manifest.cwd, `refs/heads/${manifest.branch}`) !== manifest.head) portError('Исходная ветка изменилась во время переноса.');
      await assertTarget(task, rec);
      jobStep('cherry-pick', { done: rec.mapping.length, total: manifest.commits.length });
      if (!rec.pending) {
        await git.assertPortIdle(cwd);
        await parentBaseline(cwd);
        const expectedTree = await git.previewPortPick(cwd, rec.head, source);
        if (expectedTree && expectedTree === await git.commitTree(cwd, rec.head)) {
          rec = savePort(task, { ...rec, mapping: [...rec.mapping, { source, picked: null }] });
          continue;
        }
        rec = savePort(task, { ...rec, pending: { source, expectedTree }, status: 'applying' });
      }
      if (rec.pending.source !== source) fail(409, 'Журнал переноса расходится с манифестом.');
      let cherryHead = await git.resolveCommit(cwd, 'CHERRY_PICK_HEAD');
      if (!cherryHead) {
        if (rec.pending.conflicts) fail(409, `Операция cherry-pick ${source} отменена или завершена вне Harness. Проверьте ${cwd}.`);
        await git.portPick(cwd, source, rec.head);
        head = await portCheckout(rec);
        cherryHead = await git.resolveCommit(cwd, 'CHERRY_PICK_HEAD');
        if (!cherryHead) {
          rec = savePort(task, await finishPortPick(rec, head));
          continue;
        }
      }
      if (cherryHead !== source || head !== rec.head) fail(409, `В дереве ${cwd} найдена посторонняя Git-операция (${cherryHead}).`);
      const index = await git.portIndex(cwd);
      if (!rec.pending.conflicts) {
        if (rec.pending.expectedTree || !index.conflicts.length) fail(409, `Не подтверждён конфликт ${source}. Проверьте ${cwd}.`);
        rec = savePort(task, { ...rec, status: 'conflict',
          pending: { ...rec.pending, conflicts: index.conflicts, protectedIndex: index.digest(index.conflicts) } });
      }
      if (resolve || rec.pending.expectedTree) {
        if (index.conflicts.length) fail(409, `Остались неразрешённые пути: ${index.conflicts.join(', ')}.`);
        if (index.digest(rec.pending.conflicts) !== rec.pending.protectedIndex) fail(409, 'Индекс изменён вне конфликтных путей.');
        const expectedTree = await git.stagedPortTree(cwd);
        if (rec.pending.expectedTree && rec.pending.expectedTree !== expectedTree) fail(409, 'Разрешение конфликта изменилось после проверки индекса.');
        rec = savePort(task, { ...rec, status: 'applying', sessionId: null, pending: { ...rec.pending, expectedTree } });
        const message = await git.commitMessage(cwd, source);
        await git.continuePortPick(cwd, { head: rec.head, source, expectedTree, message: `${message}\n\n(cherry picked from commit ${source})` });
        rec = savePort(task, await finishPortPick(rec, await portCheckout(rec)));
        resolve = false;
        continue;
      }
      const dispatch = (sid) => sessions.deliver(sid, {
        from: 'harness', internalDeliveryId: `port-resolve-${sid}`,
        text: `Разреши конфликт коммита ${source} в ветке ${rec.branch} для цели ${rec.target}. Отредактируй только конфликтные пути, добавь их в индекс и вызови worker_done. Git завершит Harness.`,
      });
      if (rec.sessionId && isActive(sessions.find(rec.sessionId))) {
        if (sessions.readDelivery(rec.sessionId, `port-resolve-${rec.sessionId}`)) fail(409, `Конфликт уже разбирается (${rec.sessionId}).`);
        dispatch(rec.sessionId);
        return rec;
      }
      const conflictAgent = agent || rec.agent || (caller?.kind === 'chat' ? caller.agent : null) || config.defaultAgent;
      sessions.resolveAgent(conflictAgent);
      const s = await sessions.create({
        kind: 'chat', agent: conflictAgent, cwd, workspaceId: manifest.workspaceId, title: `${tasks.key(task)}: port to ${rec.target}`,
        role: 'worker', parentId: rec.owner ?? null, taskId: task.id, branch: rec.branch,
      });
      rec = savePort(task, { ...rec, status: 'conflict', sessionId: s.id, portWorkerId: s.id });
      tasks.addLog(task.id, caller?.id || 'harness', `Перенос в ${rec.target}: конфликт ${source}`, 'port',
        { target: rec.target, branch: rec.branch, status: 'conflict', source });
      dispatch(s.id);
      return rec;
    }
    await assertPortSource(task, manifest);
    await assertTarget(task, rec);
    await assertCleanPort(rec);
    jobStep('cherry-pick', { done: rec.mapping.length, total: rec.mapping.length });
    const clean = savePort(task, { ...rec, status: 'clean', reason: null, sourceStale: false, alreadyPresent: rec.head === rec.base });
    tasks.addLog(task.id, caller?.id || 'harness', `Перенос в ${rec.target}: подтверждён HEAD ${rec.head}`, 'port',
      { target: rec.target, branch: rec.branch, status: 'clean', head: rec.head });
    return clean;
  }

  async function verifyPortResult(task, rec) {
    return portLocked(portTargetKey(task, rec.repoId, rec.target), async () => {
      const active = tasks.get(task.id).ports.find((p) => samePort(p, rec));
      if (!active?.manifest || active.sessionId !== rec.sessionId || !active.pending?.conflicts) fail(409, 'Нет подтверждённой операции разрешения конфликта.');
      return continueTransfer(tasks.get(task.id), active, null, { resolve: true });
    });
  }

  async function auditLegacyPort(rec, legacy) {
    const reject = () => fail(409, `Старый перенос в ${legacy.cwd || rec.target} не подтверждён: сверка с точным манифестом и актуальной базой не прошла. Сохраните дерево, проверьте его Git-историю и завершите перенос вручную.`);
    if (!legacy.cwd || !legacy.branch || !fs.existsSync(legacy.cwd) || legacy.branch === rec.manifest.branch ||
      legacy.branch === rec.target || legacy.branch === rec.manifest.primary || isActive(sessions.find(legacy.sessionId))) reject();
    const actual = await portCheckout(rec);
    try { await git.assertPortIdle(rec.cwd); } catch { reject(); }
    if (await parentBaseline(rec.cwd) !== actual || !await git.isAncestor(rec.cwd, rec.base, actual)) reject();
    const history = (await git.revList(rec.cwd, `${rec.base}..${actual}`)) || [];
    for (const source of rec.manifest.commits) {
      const expectedTree = await git.previewPortPick(rec.cwd, rec.head, source);
      if (expectedTree && expectedTree === await git.commitTree(rec.cwd, rec.head)) {
        rec.mapping.push({ source, picked: null });
      } else {
        if (!history.length) break;
        if (!expectedTree) reject();
        try { rec = await finishPortPick({ ...rec, pending: { source, expectedTree } }, history.shift(), { audit: true }); }
        catch { reject(); }
      }
    }
    if (history.length || rec.head !== actual) reject();
    return rec;
  }

  async function port(task, target, { agent, workspaceId, source, manifest } = {}, caller = null) {
    if (!task.targets.slice(1).includes(target)) fail(400, `${target} не входит в дополнительные целевые ветки задачи`);
    manifest ||= await capturePortManifest(task, { workspaceId: workspaceId ?? task.workspaceId ?? caller?.workspaceId, source });
    return portLocked(portTargetKey(task, manifest.repoId, target), async () => {
      task = tasks.get(task.id);
      await assertPortSource(task, manifest);
      const repo = findWs(manifest.workspaceId).path;
      const { head: base, ref: baseRef } = await git.portTarget(repo, target, config.git.networkTimeoutSec);
      if (!base) fail(400, `Целевая ветка ${target} недоступна.`);
      const rows = task.ports.filter((p) => p.target === target && !p.primary);
      const exact = rows.find((p) => p.manifest && p.repoId === manifest.repoId && p.fingerprint === manifest.fingerprint);
      const prior = rows.findLast((p) => p.manifest && p.repoId === manifest.repoId);
      const legacy = !prior && rows.find((p) => !p.repoId);
      let rec = exact;
      if (exact && prior !== exact) fail(409, `Рабочее дерево ${target} уже относится к более новому переносу.`);
      if (rec && rec.base !== base) {
        if (!rec.pending && rec.mapping.length === manifest.commits.length && await git.isAncestor(repo, rec.head, base)) return rec;
        fail(409, `Цель ${target} сместилась с ${rec.base} на ${base}. Сверьте актуальный перенос.`);
      }
      if (rec && !rec.sourceStale && !rec.pending && rec.mapping.length === manifest.commits.length && !['applying', 'conflict'].includes(rec.status)) {
        await assertCleanPort(rec);
        return rec;
      }
      await portLocked(JSON.stringify(['port-worktree', manifest.repoId]), async () => {
        if (!rec) {
          const reuse = prior?.base === base;
          const partial = prior && (prior.pending || prior.mapping.length !== prior.manifest.commits.length);
          if (partial && (!reuse || isActive(sessions.find(prior.sessionId)))) {
            fail(409, `Сначала завершите предыдущий перенос в ${prior.cwd}.`);
          }
          if (prior && !reuse && !await git.isAncestor(repo, prior.head, base)) {
            fail(409, `Цель ${target} изменилась, предыдущий HEAD ${prior.head} в неё не вошёл. Сверьте ветки.`);
          }
          if (reuse && !partial && (await portCheckout(prior) !== prior.head || await parentBaseline(prior.cwd) !== prior.head)) {
            fail(409, `Изменён предыдущий результат переноса ${prior.cwd}.`);
          }
          const wanted = git.sanitizeBranch(render(gitCfg().portBranchTemplate,
            { branch: manifest.branch, target, targetSlug: git.targetSlug(target), key: tasks.key(task) }));
          const reserved = db.tasks.flatMap((item) => item.ports).filter((p) => p.repoId === manifest.repoId && p.manifest);
          let branch = reuse ? prior.branch : legacy?.branch;
          if (!branch) {
            branch = wanted;
            for (let n = 2; reserved.some((p) => p.branch === branch) || await git.branchExists(repo, branch); n++) branch = `${wanted}-${n}`;
          }
          const main = (await git.worktrees(repo))[0].path;
          const root = git.worktreeRootFor(main, config.worktreeRoot);
          const leaf = branch.split('/').at(-1);
          let cwd = reuse ? prior.cwd : legacy?.cwd || path.join(root, leaf);
          if (!reuse && !legacy && (fs.existsSync(cwd) || reserved.some((p) => p.cwd && samePath(p.cwd, cwd)))) {
            cwd = path.join(root, `${leaf}-${portDigest([manifest.repoId, target]).slice(0, 12)}`);
            if (fs.existsSync(cwd) || reserved.some((p) => p.cwd && samePath(p.cwd, cwd))) fail(409, `Папка переноса занята: ${cwd}.`);
          }
          rec = { target, repoId: manifest.repoId, workspaceId: manifest.workspaceId, fingerprint: manifest.fingerprint,
            sourceHead: manifest.head, manifest, base, baseRef, branch, cwd, head: reuse ? prior.head : base,
            mapping: prior?.mapping || [], status: 'applying', sessionId: null, pending: prior?.pending ?? null,
            portWorkerId: reuse ? prior?.repair?.worker ?? prior?.portWorkerId : null, owner: caller?.id ?? null };
          if (legacy) rec = await auditLegacyPort(rec, legacy);
          savePort(task, rec);
        }
        if (!fs.existsSync(rec.cwd)) {
          if (rec.head !== rec.base || rec.pending || rec.mapping.some((entry) => entry.picked)) fail(409, `Пропало рабочее дерево ${rec.cwd}.`);
          jobStep('Создание worktree');
          await git.addPortWorktree(repo, rec);
          markWorktree(rec.cwd, madeBy(caller));
        }
      });
      try {
        return await continueTransfer(task, rec, caller, { agent });
      } catch (error) {
        const latest = tasks.get(task.id).ports.find((p) => samePort(p, rec));
        if (latest?.status !== 'conflict') savePort(task, { ...(latest || rec), status: 'blocked', reason: error.message });
        throw error;
      }
    });
  }

  async function resumePorts() {
    activeUpdates++;
    try {
      for (const task of db.tasks) {
        for (const port of task.ports ?? []) {
          if (port.status !== 'applying' || !port.pending?.expectedTree || !port.manifest || port.sourceStale || port.sessionId ||
              sessions.find(port.owner)?.status === 'stopped') continue;
          await portLocked(portTargetKey(task, port.repoId, port.target), async () => {
            const current = tasks.get(task.id);
            if (current.ports.filter((row) => row.repoId === port.repoId && row.target === port.target).at(-1) !== port) return;
            await assertTarget(current, port);
            await assertPortSource(current, port.manifest);
            const head = await portCheckout(port);
            if (head === port.head || await git.resolveCommit(port.cwd, 'CHERRY_PICK_HEAD')) {
              savePort(current, { ...port, reason: 'Исход незавершённого переноса не подтверждён; сохранены журнал и рабочее дерево.' });
              return;
            }
            await finishPortPick(port, head);
            await continueTransfer(current, port, null);
          }).catch(() => { /* Keep the uncertain port and its worktree for an addressed reconciliation. */ });
        }
      }
    } finally { activeUpdates--; }
  }

  return {
    hasUpdateActivity: () => activeUpdates > 0 || portLocks.size > 0,
    port: (...args) => trackUpdate(() => port(...args)),
    portCheckout: (rec) => trackUpdate(() => portCheckout(rec)),
    portSource: (task, options) => trackUpdate(() => portSource(task, options)),
    savePort, capturePortManifest, verifyPortResult, resumePorts, recordPortCommit, assertTarget, savedPortSource, rememberPortSource,
  };
}
