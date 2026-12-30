import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { git, localWorktree } from './git.js';
import { limiter } from './execution-admission.js';
import { deliveryHash, deliveryKey } from './delivery.js';
import { FULL_ACCESS_MODES, routedApprovalMode } from './launchers.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { isPlainExcluded, isPlainProject, plainFolderIdentity, verifyPlainResult } from './plain-folder-evidence.js';
import { attachmentBlock, expandClipboard, outsideClipboard } from './clipboard-attachments.js';
import { redactHistory } from './acp-recovery.js';
import { continuationAddress, continuationTail, hasResumeTopics, negatedRequest, rankResume, remainingWorkRequest, resumeTerms } from './work-resume.js';
import { investigationRequest, investigationTaskContext, executionChoice, simpleWorkQuestion, turnBriefIntent, workControlIntent } from './workflow-intent.js';
import { batchTaskTargets, configuredTaskKey, taskLinkReadOnly } from './task-intent.js';
import { batchAssignment } from './project-batch.js';
import { insidePath, samePath } from './workspace-paths.js';
import { smartEnabled } from './smart-features.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const continuationRequest = (text) => continuationTail(text) !== null || remainingWorkRequest(text);
export const fullTaskCommand = (text) => /^\/full-task(?:-harness)?(?=$|\s)/i.test(text.trim());
const routeText = (input, displayText) => {
  const request = displayText && outsideClipboard(displayText).trim();
  return request && (continuationRequest(request) || investigationRequest(request)) ? request : input;
};
const referenceText = (input, displayText) => outsideClipboard(displayText ?? input).replace(attachmentBlock, '').trim();
const greeting = (text) => /^(?:привет|здравствуй(?:те)?|добрый (?:день|вечер)|доброе утро|спасибо|hello|hi|thanks)[.!…]*$/iu.test(text);
const keyPattern = /^[A-Za-z][A-Za-z0-9_]*-\d+$/u;

function canonical(file) {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    const actual = realpathSync(file);
    return process.platform === 'win32' ? actual.toLowerCase() : actual;
  } catch { return null; }
}

export async function gitIdentity(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) fail(400, 'Нужен абсолютный путь к дереву');
  const { stdout } = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  const [tree, repo] = stdout.trimEnd().split(/\r?\n/);
  const identity = { tree: canonical(tree), repo: canonical(repo) };
  if (!identity.tree || !identity.repo) fail(409, 'Не удалось подтвердить репозиторий и рабочее дерево');
  return identity;
}

export const isWorkProject = ws => ws?.isGit === true && !ws.kind || isPlainProject(ws);
export const projectIdentity = (ws, cwd = ws?.path) => isPlainProject(ws) ? plainFolderIdentity(ws, cwd) : gitIdentity(cwd);

export function assertWorkspaceBinding(run, id, actual) {
  const saved = run?.workspaceBindings?.[id];
  if (saved && (!actual || saved.repo !== actual.repo || saved.tree !== actual.tree)) {
    fail(409, `Привязка проекта или рабочего дерева ${id} изменилась. Уточните область работы.`);
  }
}

export function createWorkRouting({ store, sessions, config, projectSettings }) {
  const { db } = store;
  const records = db.workRuns ||= {};
  const plans = () => Object.values(db.orchestrationPlans ?? {});
  const workspace = (id) => db.workspaces.find(entry => entry.id === id && isWorkProject(entry));
  const plainAt = cwd => cwd && db.workspaces.find(w => isPlainProject(w) && samePath(cwd, w.path));
  const identityAt = cwd => projectIdentity(plainAt(cwd), cwd).catch(() => null);
  const findTask = (id) => {
    const exact = db.tasks.find((task) => task.id.toUpperCase() === id);
    const external = exact ? [] : db.tasks.filter((task) => task.externalId?.toUpperCase() === id);
    return exact ?? (external.length === 1 ? external[0] : null);
  };
  const checkpoint = () => store.commitDb();
  const rootFor = (cwd, id) => {
    const entry = db.workspaces.find((w) => w.kind === 'root');
    return entry && (id ? entry.id === id : cwd && canonical(entry.path) === canonical(cwd)) ? entry : null;
  };
  const selectsContinuation = (input, scope = {}) => {
    const text = referenceText(input);
    if (continuationRequest(text)) return true;
    const ref = selectors(text, scope);
    return !!(ref.runId || ref.sessionId);
  };
  const view = (run) => ({
    id: run.id, strategy: run.strategy, reason: run.reason, state: run.state, revision: run.revision,
    ...(run.executionMode ? { executionMode: run.executionMode, preference: run.preference, assessmentPending: !!run.assessmentPending } : {}),
    ...(run.targets ? { targets: run.targets } : {}),
    ...(run.batch && { batch: run.batch }),
    taskId: run.taskId, workspaceIds: run.workspaceIds, planId: plans().find((plan) => plan.owner === run.owner)?.id ?? null,
    ...(run.state === 'selection_required' && run.candidates?.length ? { candidates: run.candidates } : {}),
    ...(run.selection ? { questionId: run.selection.questionId } : {}),
    ...(run.selection?.targetId ? { targetId: run.selection.targetId, completed: run.selection.completed === true } : {}),
  });

  function configureAgent(options) {
    const selected = options.agent || config.defaultAgent;
    const available = (id) => config.agents[id]?.enabled !== false && ['gigacode', 'mock'].includes(config.agents[id]?.launcher);
    const agent = available(selected) ? selected
      : Object.keys(config.agents).find((id) => available(id) && config.agents[id].launcher === 'gigacode');
    if (!agent) fail(409, 'Для маршрутизации из общей папки нужен настроенный GigaCode');
    const { agentCfg } = sessions.resolveAgent(agent);
    const requested = options.approvalMode ?? agentCfg.approvalMode ?? 'default';
    if (agentCfg.approvalModes?.length && !agentCfg.approvalModes.includes(requested)) {
      fail(400, 'Выбранный режим подтверждений недоступен для этого агента');
    }
    const approvalMode = routedApprovalMode(requested);
    if (agentCfg.approvalModes?.length && !agentCfg.approvalModes.includes(approvalMode)) {
      fail(409, 'У координатора нет совместимого ограниченного режима');
    }
    return { agent, approvalMode, delegatedApprovalMode: requested };
  }

  function selectors(input, scope) {
    const address = continuationAddress(referenceText(input));
    const exact = address.replace(/[.!…]+$/u, '');
    const read = (label) => new RegExp(`^(?:${label})[ \\t]*[:=][ \\t]*([\\w-]+)$`, 'iu').exec(exact)?.[1];
    const labeledTask = read('task_id');
    const task = scope.taskId ?? labeledTask ?? (keyPattern.test(exact) ? exact :
      /^https?:\/\/[^\s<>()"`«»]+$/iu.test(exact) ? configuredTaskKey(exact, config.integrations?.tasks?.urlTemplate) : null);
    const exactRun = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(exact) ? exact : null;
    const exactSession = /^s_[0-9a-f]+$/i.test(exact) ? exact : null;
    const labeledWorkspace = read('repo_id|workspace_id');
    return {
      runId: scope.workRunId ?? read('run_id|plan_id') ?? exactRun,
      sessionId: scope.sessionId ?? read('session_id') ?? exactSession,
      taskIds: task ? [task.toUpperCase()] : [],
      workspaceIds: [...new Set([...(scope.workspaceIds ?? []), ...(/^w_[\w-]+$/iu.test(labeledWorkspace ?? '') ? [labeledWorkspace] : [])])],
      worktree: scope.worktree ?? /^worktree[ \t]*[:=][ \t]*"([^"]+)"$/iu.exec(exact)?.[1],
    };
  }

  function candidates(ref, current, thematic = false) {
    const wanted = ref.taskIds.map(findTask);
    if (wanted.some((task) => !task) || ref.taskIds.length > 1 || ref.workspaceIds.some((id) => !workspace(id))) return [];
    const task = wanted[0];
    const grouped = new Map();
    const byOwner = new Map(plans().map((plan) => [plan.owner, plan]));
    const childSessions = new Map();
    const planSessions = new Map();
    for (const session of db.sessions) {
      if (session.parentId) {
        const children = childSessions.get(session.parentId) ?? [];
        children.push(session);
        childSessions.set(session.parentId, children);
      }
      if (session.plan?.planId) {
        const members = planSessions.get(session.plan.planId) ?? [];
        members.push(session);
        planSessions.set(session.plan.planId, members);
      }
    }
    const add = (owner, run, plan) => {
      if (!owner || owner.archived || owner.virtual || owner.continuityRootId || owner.kind !== 'chat' || run?.state === 'selection_required') return;
      // An admitted first request is a possible match even while waiting for memory or a worker slot.
      const pending = thematic && !owner.turnCount && run?.state === 'ready' && owner.queue?.some(item => item.from === 'user');
      if (thematic && ((!owner.turnCount && !pending) || owner.ephemeral || owner.role === 'reviewer' || owner.parentId || owner.system || run && run.state !== 'ready')) return;
      const taskId = run?.taskId ?? owner.taskId ?? null;
      if (ref.runId && run?.id !== ref.runId && plan?.id !== ref.runId) return;
      if (ref.sessionId && owner.id !== ref.sessionId && !plan?.nodes.some((node) => node.sessionId === ref.sessionId)) return;
      if (task && task.id !== taskId && !plan?.nodes.some((node) => node.taskId === task.id)) return;
      const related = [...new Set([owner, ...(childSessions.get(owner.id) ?? []), ...(planSessions.get(plan?.id) ?? [])])];
      const trees = [...new Set([...related.map((s) => s.worktreePath || s.cwd), ...(task?.worktrees ?? []).map((tree) => tree.path)].filter(Boolean))];
      const ids = [...new Set([...(run?.workspaceIds ?? []), ...related.map((s) => s.workspaceId), ...(plan?.nodes ?? []).map((node) => node.workspaceId)].filter((id) => workspace(id)))];
      if (!ref.workspaceIds.every((id) => ids.includes(id))) return;
      if (thematic && !ids.length) return;
      const activity = thematic ? related.reduce((latest, s) => s.turnCount && !s.ephemeral && !s.virtual
        ? Math.max(latest, s.lastActivityAt ?? 0, s.lastEventAt ?? 0, s.finishedAt ?? 0) : latest, pending ? owner.lastActivityAt : 0) : 0;
      grouped.set(owner.id, { owner, run, plan, taskId, ids, trees, activity, title: owner.title });
    };
    for (const run of Object.values(records)) if (run.owner) add(sessions.find(run.owner), run, byOwner.get(run.owner));
    for (const plan of plans()) if (!grouped.has(plan.owner)) add(sessions.find(plan.owner), null, plan);
    const explicit = ref.sessionId ? sessions.find(ref.sessionId) : task ? sessions.find(task.assigneeSessionId) : current?.routingId ? current : null;
    if (explicit && !explicit.plan && !grouped.has(explicit.id)) add(explicit, records[explicit.routingId], plans().find((plan) => plan.owner === explicit.id));
    if (ref.worktree && !ref.runId && !ref.sessionId) {
      const tree = canonical(ref.worktree);
      if (tree) for (const owner of db.sessions) {
        if (!owner.parentId && canonical(owner.worktreePath || owner.cwd) === tree && !grouped.has(owner.id)) add(owner, null, null);
      }
    }
    if (thematic) {
      for (const owner of db.sessions) if (!grouped.has(owner.id) && workspace(owner.workspaceId)) {
        add(owner, records[owner.routingId], byOwner.get(owner.id));
      }
      return [...grouped.values()];
    }
    if (!ref.runId && !ref.sessionId && !task && !ref.workspaceIds.length && !ref.worktree) {
      return current?.routingId && grouped.has(current.id) ? [grouped.get(current.id)] : [];
    }
    return [...grouped.values()];
  }

  async function resolve(ref, current) {
    let found = candidates(ref, current);
    if (ref.worktree || ref.workspaceIds.length) {
      const expectedTree = ref.worktree ? await gitIdentity(ref.worktree).catch(() => null) : null;
      if (ref.worktree && !expectedTree) return [];
      const repos = await Promise.all(ref.workspaceIds.map(id => projectIdentity(workspace(id)).catch(() => null)));
      if (repos.some((identity) => !identity)) return [];
      const checked = await Promise.all(found.slice(0, 32).map(async (candidate) => {
        const identities = await Promise.all(candidate.trees.slice(0, 16).map(identityAt));
        return (!expectedTree || identities.some((identity) => identity?.tree === expectedTree.tree && identity.repo === expectedTree.repo))
          && repos.every((repo) => identities.some((identity) => identity?.repo === repo.repo) ||
            Object.values(candidate.run?.workspaceBindings ?? {}).some((identity) => identity.repo === repo.repo));
      }));
      if (found.length > 32) return found.slice(0, 2); // too many candidates to confirm automatically
      found = found.filter((_, i) => checked[i]);
    }
    return found;
  }

  const publicChoice = ({ owner, run, plan, taskId, ids, activity }, confirmed) => ({
    sessionId: owner.id, runId: run?.id ?? plan?.id ?? null, taskId, lastActivityAt: activity || owner.lastActivityAt,
    title: redactHistory(owner.title ?? '').replace(/\s+/gu, ' ').trim().slice(0, 96) || owner.id,
    workspaces: ids.map((id) => ({ id, name: workspace(id)?.name ?? id })), ...(confirmed !== undefined ? { confirmed } : {}),
  });

  function prepareResumeAttachments(source, target, input) {
    const sourceDir = canonical(sessions.attachmentsDir(source.id));
    const block = sourceDir && attachmentBlock.exec(input)?.[1];
    if (!block) return [];
    const dest = sessions.attachmentsDir(target.id);
    const copied = [];
    for (const [, prefix, file] of block.matchAll(/^(\d+\. )([^\n]+)/gm)) {
      if (!path.isAbsolute(file) || canonical(path.dirname(file)) !== sourceDir) continue;
      const real = realpathSync(file);
      if (canonical(path.dirname(real)) !== sourceDir || !lstatSync(real).isFile()) fail(409, 'Вложение продолжения изменилось');
      mkdirSync(dest, { recursive: true });
      if (!lstatSync(dest).isDirectory()) fail(409, 'Папка вложений назначения изменилась');
      const name = `resume-${digest([source.id, real]).slice(0, 20)}-${path.basename(real).slice(-100)}`;
      const targetFile = path.join(dest, name);
      try {
        copyFileSync(real, targetFile, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST' || !lstatSync(targetFile).isFile() || !readFileSync(real).equals(readFileSync(targetFile))) {
          fail(409, 'Не удалось сохранить исходное вложение продолжения');
        }
      }
      copied.push(prefix + targetFile);
    }
    return copied;
  }

  async function confirmedWorkspace(candidate, identity = identityAt) {
    const trees = (await Promise.all(candidate.trees.slice(0, 12).map(identity))).filter(Boolean);
    return (await Promise.all(candidate.ids.map(async (id) => {
      const repo = await identity(workspace(id)?.path);
      const binding = candidate.run?.workspaceBindings?.[id];
      if (!repo || binding && (binding.repo !== repo.repo || binding.tree !== repo.tree)) return false;
      return !!binding || trees.some((tree) => tree.repo === repo.repo);
    }))).every(Boolean);
  }

  function candidateCheck(plan) {
    // Sequential writers in a plain folder share one copy. Check that chain once per resume.
    const plain = new Map();
    const verify = async ws => {
      const command = projectSettings?.configuredCheck(ws.id) ?? db.prefs?.checksByWorkspace?.[ws.id];
      await verifyPlainResult({ ...plan, nodes: plan.nodes.filter(n => n.state === 'accepted') }, ws, command, config.git?.excludeFromCommit);
      return true;
    };
    return async candidate => {
      if (!candidate?.cwd || !candidate.fingerprint) return false;
      if (candidate.kind === 'plain') {
        const ws = plainAt(candidate.cwd);
        if (!ws) return false;
        if (!plain.has(ws.id)) plain.set(ws.id, verify(ws).catch(() => false));
        return plain.get(ws.id);
      }
      if (!candidate.head) return false;
      const actual = await candidateEvidence(candidate.cwd, config.git?.excludeFromCommit).catch(() => null);
      return actual?.head === candidate.head && actual.fingerprint === candidate.fingerprint;
    };
  }

  async function thematicMatches(root, input, ref) {
    const tasks = new Map(db.tasks.map((task) => [task.id, task]));
    const pool = candidates(ref, null, true).filter((candidate) => !candidate.run || candidate.run.rootId === root.id)
      .map((candidate) => ({ ...candidate, searchTitle: [candidate.title, tasks.get(candidate.taskId)?.title].filter(Boolean).join(' ') }));
    const text = referenceText(input);
    // Text similarity orders the suggestions. A literal file may select a
    // checkout only if it is unique across the full, verified candidate set.
    const literalScope = !/[\r\n"'«»„“”‘’`]/u.test(text) && !negatedRequest(text);
    const literal = literalScope
      ? /\s(?:в|in)\s+((?:[\w.-]+\/)+[\w.-]+\.[\w]+)[.!]?$/iu.exec(text)?.[1] : null;
    const file = literal && !literal.split('/').some(part => part === '..' || part === '.') ? literal : null;
    const terms = file ? text.replace(file, '') : text;
    const query = continuationTail(terms) ?? terms;
    const { ranked } = rankResume(query, pool, (candidate) => {
      const terms = store.resumeTerms(candidate.owner.id);
      const task = tasks.get(candidate.taskId);
      return task?.assigneeSessionId === candidate.owner.id
        ? new Set([...terms, ...resumeTerms(task.description)]) : terms;
    });
    const checked = new Map();
    const identity = (cwd) => {
      if (!cwd) return Promise.resolve(null);
      if (!checked.has(cwd)) checked.set(cwd, identityAt(cwd));
      return checked.get(cwd);
    };
    const shown = await Promise.all(ranked.slice(0, 5).map(async (row) => ({ ...row, confirmed: await confirmedWorkspace(row.candidate, identity) })));
    let first = literalScope && ref.workspaceIds.length && pool.length === 1
      ? shown.find(row => row.candidate === pool[0] && row.confirmed && row.strong) : undefined;
    if (!first && file && pool.length <= 5) {
      const verified = await Promise.all(pool.map(async candidate => ({ candidate, confirmed: await confirmedWorkspace(candidate, identity) })));
      const fileMatches = verified.every(row => row.confirmed) ? await Promise.all(verified.map(async row => {
        const paths = [...new Set([...row.candidate.trees, ...row.candidate.ids.filter(id => row.candidate.run?.workspaceBindings?.[id])
          .map(id => workspace(id)?.path)])].filter(cwd => !samePath(cwd, root.path));
        if (paths.length > 8) return null;
        const roots = await Promise.all(paths.map(identity));
        if (!roots.length || roots.some(root => !root)) return null;
        const matches = await Promise.all(roots.map(async ({ tree, kind }) => {
          if (kind === 'plain') {
            if (isPlainExcluded(file, config.git?.excludeFromCommit)) return false;
            const target = path.join(tree, file);
            const real = canonical(target);
            return !!real && samePath(target, real) && insidePath(tree, real) && !!lstatSync(real, { throwIfNoEntry: false })?.isFile();
          }
          const listed = await git(tree, ['--literal-pathspecs', 'ls-files', '-z', '--', file]).catch(() => null);
          return listed ? listed.stdout.split('\0').includes(file) : null;
        }));
        return matches.includes(null) ? null : matches.includes(true);
      })) : [];
      if (!fileMatches.includes(null) && fileMatches.filter(Boolean).length === 1) first = verified[fileMatches.indexOf(true)];
    }
    let chosen = first?.candidate.owner.turnCount && !sessions.cliLive(first.candidate.owner.id) ? first.candidate : null;
    if (chosen && ranked.some(({ candidate }) => candidate !== chosen && candidate.ids.some((id) => chosen.ids.includes(id)) &&
      (!candidate.owner.turnCount || sessions.isRunning(candidate.owner.id) || candidate.plan?.nodes.some((node) => node.access === 'write' &&
        ['running', 'dispatching', 'verifying'].includes(node.state))))) chosen = null;
    if (chosen) {
      const writers = (chosen.plan?.nodes ?? []).filter(node => node.state === 'accepted' && node.access === 'write');
      const accepted = writers.flatMap(node => node.evidence?.candidates ?? []);
      if (writers.some(node => node.unknown || !node.evidence?.candidates?.length) || accepted.length > 12 ||
          !(await Promise.all(accepted.map(candidateCheck(chosen.plan)))).every(Boolean)) {
        const suggestion = shown.find(row => row.candidate === chosen);
        if (suggestion) suggestion.confirmed = false;
        chosen = null;
      }
    }
    return { chosen, choices: shown.map(({ candidate, confirmed }) => publicChoice(candidate, confirmed)) };
  }

  const pending = new Map();
  const choosing = new Map();
  const receipts = new Map();

  function indexMessage(run, request, order, position = run.requests.length - 1) {
    if (!request.message || records[run.id] !== run) return;
    const { clientMessageId, sourceId } = request.message;
    let sources = receipts.get(clientMessageId);
    if (!sources) receipts.set(clientMessageId, sources = new Map());
    let entries = sources.get(sourceId);
    if (!entries) sources.set(sourceId, entries = []);
    entries.push({ run, request, order: order ?? 0, position });
    if (order === undefined && (sources.size > 1 || entries.length > 1)) {
      // Preserve the saved run order when historical aliases share a message ID.
      const positions = new Map(Object.keys(records).map((id, index) => [id, index]));
      for (const group of sources.values()) {
        for (const entry of group) entry.order = positions.get(entry.run.id);
      }
    }
  }

  function unindexMessage(request) {
    const { clientMessageId, sourceId } = request.message;
    const sources = receipts.get(clientMessageId);
    const entries = sources.get(sourceId);
    entries.splice(entries.findIndex((entry) => entry.request === request), 1);
    if (!entries.length) sources.delete(sourceId);
    if (!sources.size) receipts.delete(clientMessageId);
  }

  for (const [order, run] of Object.values(records).entries()) {
    for (const [position, request] of run.requests.entries()) indexMessage(run, request, order, position);
  }

  function messageRequest(input, scope, delivery) {
    if (delivery?.clientMessageId == null) return null;
    deliveryKey(delivery.clientMessageId);
    if (delivery.deliveryMode && !['queue', 'steer'].includes(delivery.deliveryMode)) fail(400, 'deliveryMode: нужно queue или steer');
    return { sourceId: sessions.continuityId(delivery.sourceId), clientMessageId: delivery.clientMessageId,
      hash: digest([deliveryHash(input, delivery.cut, delivery.deliveryMode ?? 'queue'), scope, ...(delivery.force ? [true] : [])]) };
  }

  function findMessage(sourceId, id) {
    deliveryKey(id);
    const sources = receipts.get(id);
    if (!sources) return null;
    const canonical = sessions.continuityId(sourceId);
    let found = null;
    // Continuity can change while the router is running. Resolve only the
    // origins that actually used this ID, keeping the original address indexed.
    for (const [origin, entries] of sources) {
      if (origin !== sourceId && sessions.continuityId(origin) !== canonical) continue;
      for (const entry of entries) {
        if (!found || entry.order < found.order || entry.order === found.order && entry.position < found.position) found = entry;
      }
    }
    return found;
  }

  function messageStatus({ run, request }) {
    const owner = request.targetId ?? run.owner;
    const sessionId = sessions.continuityId(owner ?? request.message.sourceId);
    const routing = { ...view(run), strategy: request.kind, revision: request.revision };
    const result = { sessionId, routing, queued: false };
    if (request.phase === 'cancelled' || request.phase === 'rejected') return { ...result, routingStatus: request.phase };
    if (request.phase === 'pending') return { ...result, routingStatus: pending.has(request.key) ? 'pending' : 'interrupted' };
    // Older builds stored the release picker as a route to the same chat.
    // It has no user delivery to match against the transcript. Only retire
    // it after the server recorded that its question was answered or skipped.
    if (request.bound && request.deliveryExpected === false && !request.jumped &&
        request.kind === 'reuse' && run.strategy === 'reuse' && !run.selection &&
        request.message?.sourceId === request.targetId && request.targetId === sessionId &&
        sessions.find(sessionId)?.releaseIntake === null) {
      return { ...result, routingStatus: 'routed', resolvedIntakeId: request.message.clientMessageId };
    }
    if (!request.deliveryExpected) return { ...result, ...(request.jumped && { jumped: true }),
      routingStatus: request.kind === 'reuse' ? 'routed' : 'selection_required' };
    const receipt = request.bound && sessions.readDelivery(sessionId, request.receiptId ?? request.message.clientMessageId, request.key);
    if (!receipt) return { ...result, routingStatus: 'unknown_delivery' };
    return { ...result, ...receipt, routingStatus: receipt.receipt.state === 'cancelled' ? 'cancelled' : 'routed' };
  }

  function readMessage(sourceId, id) {
    const record = findMessage(sourceId, id);
    return record && messageStatus(record);
  }

  function cancelMessage(sourceId, id) {
    const record = findMessage(sourceId, id);
    if (!record) return null;
    const current = messageStatus(record);
    if (current.routingStatus === 'cancelled') return current;
    if (current.routingStatus === 'unknown_delivery') fail(409, 'Исход передачи по маршруту неизвестен');
    if (current.routingStatus === 'routed') {
      if (record.request.deliveryExpected) sessions.cancelDelivery(current.sessionId, record.request.receiptId ?? id, record.request.key);
      return messageStatus(record);
    }
    const previous = record.request.phase;
    const state = record.run.state;
    record.request.phase = 'cancelled';
    if (!record.run.owner || current.routingStatus === 'selection_required') record.run.state = 'cancelled';
    try { checkpoint(); } catch (error) {
      record.request.phase = previous;
      record.run.state = state;
      throw error;
    }
    const owner = current.routingStatus === 'selection_required' && sessions.find(record.run.owner);
    if (owner?.routingId === record.run.id) {
      if (record.run.selection?.questionId) sessions.expireQuestion(owner.id, record.run.selection.questionId, 'cancelled');
      sessions.update(owner.id, { workRoute: view(record.run) });
    }
    return messageStatus(record);
  }

  function replayMessage(input, scope, delivery) {
    const message = messageRequest(input, scope, delivery);
    if (!message) return null;
    const record = findMessage(message.sourceId, message.clientMessageId);
    if (!record) return null;
    if (record.request.message.hash !== message.hash) fail(409, 'Сообщение с этим clientMessageId уже принято с другим содержимым');
    return messageStatus(record);
  }

  function bindMessage(admission, run, session, kind, expected, jumped = false) {
    const request = {
      key: admission.request.key, revision: run.revision, kind, at: Date.now(),
      message: admission.request.message, targetId: session.id, deliveryExpected: expected, bound: true, ...(jumped && { jumped }),
    };
    run.requests.push(request);
    delete records[admission.run.id];
    try { checkpoint(); } catch (error) {
      run.requests.pop();
      records[admission.run.id] = admission.run;
      throw error;
    }
    unindexMessage(admission.request);
    indexMessage(run, request);
  }

  function open(root, input, options = {}, scope = {}, current = null, delivery = {}) {
    const message = messageRequest(input, scope, delivery);
    const keyScope = scope.taskIds ? { ...scope, taskIds: [...scope.taskIds].sort(), workspaceIds: [...scope.workspaceIds].sort() } : scope;
    // A retry or an addressed continuation keeps its identity. Distinguish unkeyed new launches.
    const launchMode = options.autonomy && !options.requestId && !options.startTask && !scope.taskId && !scope.worktree && !selectsContinuation(input, scope)
      ? ['autonomy', options.autonomy] : [];
    const key = message ? digest([message.sourceId, message.clientMessageId])
      : digest([root.id, ...(options.requestId ? ['submission', options.requestId] : []), input.trim(), ...(!scope.taskIds && config.orchestration?.strategy && config.orchestration.strategy !== 'adaptive' ? [config.orchestration.strategy] : []), options.agent ?? current?.agent ?? null, options.model ?? null, options.approvalMode ?? null, ...launchMode, keyScope, ...(options.startTask ? ['task-intent'] : options.workflow ? [options.workflow.hash] : [])]);
    const inFlight = pending.get(key);
    if (inFlight) {
      if (message && inFlight.hash !== message.hash) fail(409, 'Сообщение с этим clientMessageId уже принято с другим содержимым');
      return inFlight.result;
    }
    let admission = null;
    if (message) {
      const request = { key, kind: 'inspect', phase: 'pending', revision: 1, at: Date.now(), message };
      const run = { id: randomUUID(), rootId: root.id, owner: null, strategy: 'inspect', state: 'admitting', revision: 1, workspaceIds: [], requests: [request] };
      records[run.id] = run;
      try { checkpoint(); } catch (error) { delete records[run.id]; throw error; }
      indexMessage(run, request);
      admission = { run, request };
    }
    const result = Promise.resolve().then(async () => {
      try {
        return await runOpen(root, input, options, scope, current, key, admission, delivery);
      } catch (error) {
        if (admission && records[admission.run.id] && admission.request.phase === 'pending') {
          admission.request.phase = 'rejected';
          admission.run.state = 'rejected';
          checkpoint();
        }
        throw error;
      }
    }).finally(() => pending.delete(key));
    pending.set(key, { result, hash: message?.hash });
    return result;
  }

  async function runOpen(root, original, options, scope, current, key, admission, delivery) {
    const input = original.trim();
    const messageText = original;
    const cancelled = () => admission?.request.phase === 'cancelled';
    const cancelledResult = () => ({ session: sessions.get(admission.request.message.sourceId), routing: view(admission.run) });
    if (cancelled()) return cancelledResult();
    const duplicate = !admission && Object.values(records).find((run) => run.requests.some((request) => request.key === key));
    if (duplicate) {
      const session = sessions.find(duplicate.owner);
      if (!session || session.archived) fail(409, 'Предыдущий запрос сохранён, но его чат недоступен. Укажите точный ID продолжения.');
      const request = duplicate.requests.find(item => item.key === key);
      const sent = options.startTask && request.receiptId && sessions.readDelivery(session.id, request.receiptId);
      return { session: request.jumped ? { ...session, jumped: true } : session,
        routing: { ...view(duplicate), strategy: request.kind }, ...(sent && { delivery: sent }), duplicate: true };
    }

    if (options.loadTaskPrompt) {
      const taskInput = await options.loadTaskPrompt();
      if (cancelled()) return cancelledResult();
      options = { ...options, taskInput };
    }
    if (options.startTask) {
      const run = { id: randomUUID(), rootId: root.id, owner: null, strategy: 'reuse', reason: 'Найден маршрут задачи', state: 'ready', revision: 1, workspaceIds: [], requests: [] };
      let deliveryResult;
      const source = delivery.sourceId && sessions.get(delivery.sourceId);
      const attachments = attachmentBlock.exec(messageText);
      const send = (session, executionText, recordOnly = false) => {
        if (cancelled()) fail(409, 'Передача задачи отменена');
        if (session.jumped && !recordOnly) {
          const requested = options.approvalMode;
          const ownerMode = session.delegatedApprovalMode ?? session.approvalMode ?? config.agents[session.agent]?.approvalMode ?? 'default';
          if ((requested === 'plan' && ownerMode !== 'plan') ||
              (requested === 'default' && (ownerMode === 'auto-edit' || FULL_ACCESS_MODES.includes(ownerMode))) ||
              (requested === 'auto-edit' && FULL_ACCESS_MODES.includes(ownerMode))) {
            fail(409, 'У выбранного чата более широкий режим доступа; смените его перед продолжением');
          }
        }
        if (session.jumped && attachments && source && source.id !== session.id) {
          const copies = prepareResumeAttachments(source, session, messageText);
          if (copies.length) {
            executionText = `${(executionText ?? messageText).replace(attachmentBlock, '')}\n\nВложения:\n${copies.join('\n')}`;
          }
        } else if (executionText && (attachments || delivery.displayText)) {
          executionText += `\n\n${delivery.displayText ? messageText : attachments[0].trim()}`;
        }
        run.owner = session.id;
        run.taskId = session.taskId;
        records[run.id] = run;
        if (admission) bindMessage(admission, run, session, 'reuse', true);
        else {
          run.requests.push({ key, kind: 'reuse', revision: 1, at: Date.now(), receiptId: options.receiptId,
            ...(session.jumped && { jumped: true }) });
          checkpoint();
        }
        const input = { ...delivery, clientMessageId: delivery.clientMessageId ?? options.receiptId,
          routeKey: admission?.request.key, from: 'user', text: messageText, executionText,
          requestText: delivery.requestText ?? (options.userRequest ? options.originalText ?? messageText : undefined) };
        deliveryResult = recordOnly ? sessions.recordUserRequest(session.id, input) : sessions.deliver(session.id, input);
      };
      const result = await options.startTask({ cancelled, send, hasAttachments: !!delivery.displayText || !!attachments });
      if (cancelled()) return cancelledResult();
      if (!run.owner) {
        run.owner = result.session.id;
        run.taskId = result.session.taskId;
        records[run.id] = run;
        if (admission) bindMessage(admission, run, result.session, 'reuse', false, result.session.jumped);
        else {
          run.requests.push({ key, kind: 'reuse', revision: 1, at: Date.now(), ...(result.session.jumped && { jumped: true }) });
          checkpoint();
        }
      }
      return { session: result.session, delivery: deliveryResult, routing: view(run) };
    }
    const query = routeText(input, delivery.displayText);
    const addressInput = referenceText(input, delivery.displayText);
    const readQuestion = simpleWorkQuestion(query);
    const investigating = investigationRequest(query) || (!options.workflow && taskLinkReadOnly(addressInput,
      config.integrations?.tasks?.urlTemplate, config.integrations?.tasks?.enabled === true));
    const repairing = admission?.run.selection?.action === 'rework' || remainingWorkRequest(addressInput);
    const statusQuery = workControlIntent(query) === 'status';
    const verbatim = delivery.cut || query.startsWith('/') || statusQuery;
    const keepOwner = options.keepOwner === true;
    const branch = keepOwner && current?.branchedFrom && !current.turnCount && current.continuation?.shared;
    const ref = keepOwner ? { taskIds: [], workspaceIds: [...(branch?.workspaceIds ?? [])] } : selectors(addressInput, scope);
    if (branch && (root.id !== branch.rootId || canonical(current.cwd) !== canonical(root.path) ||
        ref.workspaceIds.some(id => !workspace(id)))) fail(409, 'Проекты исходного чата изменились. Сверьте рабочую папку.');
    // A single, unquoted tracker URL can supply context for a read-only investigation.
    // It does not choose a chat, start a writer or assign an existing task.
    if (investigating && !ref.taskIds.length && !ref.sessionId && !ref.runId && !/[\r\n]/u.test(addressInput)) {
      const links = addressInput.match(/(?:^|\s)https?:\/\/\S+/giu) ?? [];
      const key = links.length === 1 && configuredTaskKey(links[0].trim().replace(/[.,;:!?]+$/, ''), config.integrations?.tasks?.urlTemplate);
      if (key && findTask(key)) ref.taskIds = [key];
    }
    const targets = keepOwner ? null : scope.taskIds ? scope.taskIds.map(id => {
      const task = db.tasks.find(item => item.id === id);
      if (!task || task.hidden || task.status === 'done' || !workspace(task.workspaceId) || !scope.workspaceIds.includes(task.workspaceId)) fail(409, 'Карточка недоступна для групповой передачи');
      return { taskId: id, externalId: task.externalId ?? null, workspaceId: task.workspaceId };
    }) : !scope.taskId && !ref.runId && !ref.sessionId && !ref.worktree ? batchTaskTargets(query, db.tasks, ref.workspaceIds, config.integrations?.tasks?.urlTemplate) : null;
    if (targets) {
      ref.taskIds = [];
      if (!ref.workspaceIds.length) ref.workspaceIds = [...new Set(targets.map(target => target.workspaceId).filter(Boolean))];
    }
    if (!scope.taskId && options.ignoreImplicitTask && !repairing &&
        (!investigating || ref.taskIds.length === 1 && !findTask(ref.taskIds[0]))) ref.taskIds = [];
    if (!investigating && repairing && !ref.runId && !ref.sessionId && !ref.taskIds.length && current?.taskId) {
      ref.taskIds = [current.taskId.toUpperCase()];
      ref.sessionId = current.id;
    }
    const task = ref.taskIds.length === 1 ? findTask(ref.taskIds[0]) : null;
    const knownWork = task && (task.assigneeSessionId || plans().some((plan) => plan.nodes.some((node) => node.taskId === task.id)));
    if (!ref.workspaceIds.length && workspace(task?.workspaceId)) ref.workspaceIds.push(task.workspaceId);
    const unassignedTask = repairing && task && !knownWork && !ref.runId && !ref.sessionId && !ref.worktree;
    const resuming = !keepOwner && !targets && !statusQuery && !readQuestion && !investigating && !unassignedTask && (selectsContinuation(addressInput, scope) || !!ref.runId || !!ref.sessionId || !!knownWork || !!ref.worktree || current?.workRoute?.state === 'selection_required');
    const resumeTopic = continuationTail(addressInput);
    const thematic = resuming && !repairing && resumeTopic && hasResumeTopics(resumeTopic) && !current?.turnCount &&
      !ref.runId && !ref.sessionId && !ref.taskIds.length && !ref.worktree &&
      !ref.workspaceIds.some((id) => !workspace(id)) && !delivery.cut && !delivery.force && delivery.deliveryMode !== 'steer';
    const contextual = smartEnabled(config, 'context');
    const memory = contextual && thematic && !options.selectedCandidate ? await thematicMatches(root, addressInput, ref) : null;
    const currentWork = current?.workRoute?.strategy === 'direct' && !current.taskId ? null : current;
    const found = options.selectedCandidate ? [options.selectedCandidate]
      : memory ? (memory.chosen ? [memory.chosen] : []) : resuming && (contextual || !thematic) ? await resolve(ref, currentWork) : [];
    const unboundContinuation = resuming && !ref.runId && !ref.sessionId &&
      !ref.taskIds.length && !ref.worktree && !found.length;
    const repairChoices = contextual && unboundContinuation && (repairing || !resumeTopic || !hasResumeTopics(resumeTopic))
      ? await Promise.all(candidates(ref, null, true)
      .filter((candidate) => (!candidate.run || candidate.run.rootId === root.id) &&
        (candidate.taskId ? !['done', 'cancelled'].includes(findTask(candidate.taskId.toUpperCase())?.status) :
          candidate.plan?.nodes.some((node) => node.state !== 'accepted')))
      .sort((a, b) => b.activity - a.activity).slice(0, 5)
      .map(async (candidate) => publicChoice(candidate, !sessions.cliLive(candidate.owner.id) && await confirmedWorkspace(candidate)))) : [];
    if (cancelled()) return cancelledResult();
    if (found.length === 1) {
      const { owner, run, taskId, ids, plan } = found[0];
      if (sessions.cliLive(owner.id)) fail(409, 'Существующий чат занят внешним CLI');
      if (!options.selectedCandidate && (ref.runId || ref.sessionId) &&
          (run ? run.rootId !== root.id : !belongsToWorkspace(owner, root))) {
        fail(409, 'Адресованный чат не привязан к этой области работы');
      }
      // An exact run ID can bypass thematic matching, but cannot rebind the saved checkout.
      await Promise.all(Object.keys(run?.workspaceBindings ?? {}).map(async id => {
        assertWorkspaceBinding(run, id, await projectIdentity(workspace(id)).catch(() => null));
      }));
      const reuse = run ?? { id: randomUUID(), rootId: root.id, owner: owner.id, taskId, workspaceIds: ids,
        strategy: 'reuse', reason: plan ? 'Совпали точные сведения принятого плана' : 'Подтверждён существующий исполнитель', state: 'ready', revision: 1, requests: [] };
      const last = reuse.revision;
      const planRevision = plan?.revision ?? null;
      const currentCandidate = candidateCheck(plan);
      const invalid = await Promise.all((plan?.nodes ?? []).filter((node) =>
        node.state === 'accepted' && (node.access === 'write' || admission?.run.selection)).map(async (node) => {
        if (node.unknown || !node.evidence?.candidates?.length) return node.id;
        if (admission?.run.selection && node.access === 'write' && !node.kind) {
          return await sessions.hooks?.acceptedAssignmentCurrent?.(node) ? null : node.id;
        }
        for (const source of node.evidence.candidates) if (!await currentCandidate(source)) return node.id;
        return null;
      }));
      const invalidated = invalid.filter(Boolean);
      if (cancelled()) return cancelledResult();
      if (sessions.find(owner.id) !== owner || owner.archived || owner.continuityRootId || sessions.cliLive(owner.id)) fail(409, 'Чат назначения изменился во время выбора');
      const ownerMode = owner.delegatedApprovalMode ?? owner.approvalMode ?? config.agents[owner.agent]?.approvalMode ?? 'default';
      const selecting = ['selection_required', 'cancelled'].includes(current?.workRoute?.state);
      const usesStoredMode = current && options.approvalMode === current.approvalMode;
      const requested = usesStoredMode && (selecting || current.id === owner.id)
        ? current.delegatedApprovalMode ?? (selecting && current.approvalMode === 'default' ? undefined : options.approvalMode)
        : options.approvalMode;
      if ((requested === 'plan' && ownerMode !== 'plan') ||
          (requested === 'default' && (ownerMode === 'auto-edit' || FULL_ACCESS_MODES.includes(ownerMode))) ||
          (requested === 'auto-edit' && FULL_ACCESS_MODES.includes(ownerMode))) {
        fail(409, 'У выбранного чата более широкий режим доступа; смените его перед продолжением');
      }
      if (admission && sessions.readDelivery(owner.id, delivery.clientMessageId)) fail(409, 'ID уже принадлежит другой доставке');
      if (admission?.run.selection) {
        if (invalidated.length || planRevision !== (plan?.revision ?? null)) fail(409, 'Подтверждённая область успела измениться');
        if (admission.run.sourceMessageId) {
          const choice = admission.run.selection.choices.find(item => item.sessionId === owner.id);
          if (!choice || choice.binding !== await checkoutBinding(found[0])) fail(409, 'Ветка или рабочая копия изменилась');
          const latest = assessmentSource(current, false);
          if (current.workAssessment !== admission.run || latest.id !== admission.run.sourceMessageId ||
              sessions.autonomy(current) === 'no_questions' || planRevision !== (plan?.revision ?? null) ||
              admission.run.state !== 'selection_required' || !assessmentCandidates(current).some(item => item.owner === owner)) {
            fail(409, 'Предложение продолжения устарело');
          }
        }
        const completed = !repairing && !!plan?.nodes.length && plan.nodes.every((node) => node.state === 'accepted');
        const source = admission.run;
        const request = admission.request;
        const origin = sessions.get(request.message.sourceId);
        const copies = completed ? [] : prepareResumeAttachments(origin, owner, messageText);
        const attachmentContext = copies.length ? `\n\nКопии вложений в этом чате:\n${copies.join('\n')}` : '';
        const { kind, targetId, deliveryExpected, bound } = request;
        Object.assign(request, { kind: 'reuse', targetId: owner.id, deliveryExpected: !completed, bound: true });
        source.state = 'resolved';
        Object.assign(source.selection, { targetId: owner.id, completed });
        const answerReceipt = options.answerMessage && { ...request, message: options.answerMessage, receiptId: request.message.clientMessageId };
        if (answerReceipt) source.requests.push(answerReceipt);
        try { checkpoint(); } catch (error) {
          if (answerReceipt) source.requests.pop();
          Object.assign(request, { kind, targetId, deliveryExpected, bound });
          Object.assign(source.selection, { targetId: null, completed: false });
          source.state = 'selection_required';
          throw error;
        }
        if (answerReceipt) indexMessage(source, answerReceipt);
        if (!completed) sessions.deliver(owner.id, { ...delivery, routeKey: request.key, from: 'user', text: messageText,
          executionText: `[harness] Продолжение выбранной работы. Сохрани подтверждённые результаты.\n\n${messageText}${attachmentContext}` });
        sessions.completeRouteQuestion(current.id, source.selection.questionId, options.choiceLabel);
        if (!source.sourceMessageId) sessions.update(current.id, { workRoute: view(source) });
        checkpoint();
        return { session: owner, routing: view(source) };
      }
      records[reuse.id] = reuse;
      if (run) reuse.revision++;
      if (run && owner.routingId === run.id) sessions.update(owner.id, { workRoute: view(run) });
      if (reuse.revision === last + Number(!!run) && planRevision === (plan?.revision ?? null)) reuse.lastReconciliation = { revision: reuse.revision, planRevision, at: Date.now(), invalidated };
      if (admission) bindMessage(admission, reuse, owner, 'reuse', true);
      else {
        reuse.requests.push({ key, revision: reuse.revision, kind: 'reuse', at: Date.now() });
        checkpoint();
      }
      const continuation = plan ? `[harness] Продолжение принятого плана ${plan.id}, ревизия ${plan.revision}. Сохрани состояние узлов и принятые критерии. Сверь plan_status; действующие попытки продолжаются.`
        : '[harness] Продолжение существующего чата. Сохрани назначение, рабочее дерево и подтверждённые результаты.';
      const drift = invalidated.length ? `\nСнимки изменились: ${invalidated.join(', ')}. Старое подтверждение относится только к сохранённому снимку.` : '';
      const source = delivery.sourceId && sessions.get(delivery.sourceId);
      const copies = source && source.id !== owner.id ? prepareResumeAttachments(source, owner, messageText) : [];
      const copiedFiles = copies.length ? `\n\nКопии вложений в этом чате:\n${copies.join('\n')}` : '';
      const executionText = verbatim ? (copies.length ? messageText + copiedFiles : undefined)
        : `${continuation}${drift}\n\n${messageText}${copiedFiles}`;
      const sent = sessions.deliver(owner.id, { ...delivery, routeKey: admission?.request.key, from: 'user',
        text: messageText, executionText });
      checkpoint();
      return { session: owner, routing: { ...view(reuse), strategy: 'reuse' }, delivery: sent };
    }

    const unknownWorkspace = ref.workspaceIds.some((id) => !workspace(id));
    const simple = !targets && !options.workflow && (statusQuery || readQuestion || greeting(query));
    const missingTargets = targets && (!targets.length || targets.some(target => !workspace(target.workspaceId)));
    const unresolvedScope = missingTargets || unknownWorkspace || !simple && (ref.taskIds.length > 1 || !!ref.worktree || (ref.taskIds.length === 1 && !task));
    const workspaceCount = new Set(scope.workspaceIds ?? []).size;
    const batch = !targets && !task && !unresolvedScope && !options.startTask && !simple && !investigating &&
      batchAssignment(addressInput, db.workspaces.filter(w => !ref.workspaceIds.length || ref.workspaceIds.includes(w.id)));
    const decision = executionChoice(query, { preference: config.orchestration?.strategy, batch,
      approvalMode: options.approvalMode ?? current?.approvalMode ?? config.agents[options.agent ?? current?.agent ?? config.defaultAgent]?.approvalMode,
      workspaceCount, targetCount: targets?.length, simple, investigating,
      // The routed coordinator can still declare a finding without a semantic
      // lookup. Disabling context turns off candidate discovery for ordinary chats.
      mayAssess: (!simple || smartEnabled(config, 'context')) && !query.trimStart().startsWith('/') });
    if (!decision.batch && decision.preference === 'adaptive' && decision.executionMode === 'team' && workspaceCount > 1 && !targets &&
        smartEnabled(config, 'context') && !query.trimStart().startsWith('/')) decision.assessmentPending = true;
    const reason = memory?.choices.length ? 'Уточните, какую работу продолжить'
      : found.length > 1 ? 'Выберите подходящую работу'
      : resuming ? 'Связь с существующей работой не подтверждена; нужен точный ID'
        : missingTargets ? 'Нет подходящих карточек с подтверждёнными проектами' : unresolvedScope ? 'Область задачи не подтверждена'
          : decision.reason;
    const blocked = resuming || unresolvedScope;
    const strategy = !blocked && decision.executionMode === 'team' ? 'delegate'
      : !blocked && simple && decision.executionMode === 'solo' ? 'direct' : 'inspect';
    const agentOptions = blocked ? {} : configureAgent({ ...options, agent: options.agent ?? current?.agent });
    const bindings = blocked ? {} : Object.fromEntries(await Promise.all(ref.workspaceIds.map(async id => [id, await projectIdentity(workspace(id))])));
    if (branch && !blocked) for (const id of ref.workspaceIds) assertWorkspaceBinding(branch, id, bindings[id]);
    if (cancelled()) return cancelledResult();
    const run = { id: randomUUID(), rootId: root.id, owner: null, taskId: ref.taskIds.length === 1 ? findTask(ref.taskIds[0])?.id ?? null : null,
      workspaceIds: ref.workspaceIds.filter((id) => workspace(id)), workspaceBindings: bindings, ...(targets ? { targets } : {}), strategy, ...decision, reason, assessmentPending: !blocked && decision.assessmentPending, state: blocked ? 'selection_required' : 'ready', revision: 1,
      candidates: memory?.choices ?? (repairChoices.length ? repairChoices : found.slice(0, 5).map((candidate) => publicChoice(candidate))),
      requests: admission ? [] : [{ key, revision: 1, kind: strategy, at: Date.now() }] };
    if (targets?.some(({ taskId }) => {
      const assignee = sessions.find(db.tasks.find(task => task.id === taskId)?.assigneeSessionId);
      return assignee && !assignee.archived && !['done', 'failed', 'stopped'].includes(assignee.status);
    })) fail(409, 'У выбранной карточки уже есть исполнитель');
    const canAttach = current && !current.turnCount && (!current.routingId || current.workRoute?.state === 'selection_required');
    if (keepOwner && current && !canAttach) fail(409, 'Состояние чата изменилось во время приёма сообщения.');
    const session = canAttach ? current : await sessions.create({ ...options, ...agentOptions,
      userModelOverride: options.userRequest ? options.model : undefined, kind: 'chat', cwd: root.path, workspaceId: root.id, role: 'coordinator', atRoot: true, prompt: undefined });
    if (cancelled()) {
      if (!canAttach) sessions.remove(session.id);
      return cancelledResult();
    }
    if (admission && !blocked && sessions.readDelivery(session.id, delivery.clientMessageId)) fail(409, 'ID уже принадлежит другой доставке');
    if (!blocked && canAttach && current.agent !== agentOptions.agent) fail(409, 'Создайте задание через GigaCode в общей папке');
    records[run.id] = run;
    run.owner = session.id;
    if (admission) bindMessage(admission, run, session, strategy, !blocked);
    sessions.update(session.id, { ...(task && !blocked && !investigating ? { taskId: task.id } : {}), ...(investigating && !blocked ? { investigationOnly: true } : {}), ...(options.workflow ? { workflow: options.workflow } : {}), role: 'coordinator', atRoot: true, readOnly: true, approvalMode: agentOptions.approvalMode ?? routedApprovalMode(session.approvalMode),
      delegatedApprovalMode: agentOptions.delegatedApprovalMode ?? (blocked ? options.approvalMode ?? current?.delegatedApprovalMode ?? null : null), routingId: run.id, workRoute: view(run) });
    checkpoint();
    if (!blocked && strategy !== 'direct') sessions.note(session.id, `WorkRun ${run.id}. ${reason}.`, 'work-run');
    let sent;
    if (blocked) {
      const confirmed = (memory?.choices ?? repairChoices).filter((choice) => choice.confirmed);
      if (confirmed.length >= 2 || unboundContinuation) {
        const options = confirmed.map((choice) => ({
          label: choice.title, description: choice.workspaces.map((ws) => ws.name).join(', '), value: choice.sessionId,
        }));
        const request = run.requests[0];
        if (!request.message) {
          request.message = { sourceId: session.id, clientMessageId: randomUUID(), hash: key };
          indexMessage(run, request);
        }
        request.targetId = session.id;
        run.selection = { input: delivery.displayText ? undefined : messageText, scope, displayText: delivery.displayText,
          ...(confirmed.length ? {} : { exactTargetRequired: true }),
          clientMessageId: request.message.clientMessageId,
          choices: confirmed.map((choice, index) => ({ sessionId: choice.sessionId, runId: choice.runId,
            title: choice.title, label: options[index].label, workspaces: choice.workspaces })) };
        const prompt = confirmed.length ? 'Какую работу продолжить?' : 'Укажите ключ сохранённой задачи, ID чата или WorkRun для продолжения.';
        const msg = sessions.openQuestion(session.id, prompt, options, { source: 'routing', optional: true });
        run.selection.questionId = msg.id;
        run.selection.turn = msg.turn;
        sessions.update(session.id, { workRoute: view(run) });
      } else sessions.note(session.id, reason + '.');
    } else {
      const taskContext = investigating ? investigationTaskContext(task) : '';
      const adaptive = !verbatim && strategy !== 'direct' && turnBriefIntent(query, { crossRepo: run.workspaceIds.length > 1 });
      const formatted = !verbatim && !investigating && strategy !== 'direct' ? options.prompt : undefined;
      sent = sessions.deliver(session.id, { ...delivery, routeKey: admission?.request.key, from: 'user',
        requestText: delivery.requestText ?? (options.userRequest ? delivery.displayText ?? messageText : undefined),
        text: options.taskInput || adaptive || delivery.displayText ? messageText : formatted ?? messageText,
        taskInput: verbatim ? undefined : options.taskInput,
        executionText: verbatim ? undefined : taskContext ? `${messageText}\n\n${taskContext}`
          : (adaptive || delivery.displayText) && formatted !== messageText ? formatted : undefined });
    }
    checkpoint();
    return { session, routing: view(run), delivery: sent };
  }

  function choose(session, { questionId, expectedTurn, answer, skip }, scope = {}, delivery = {}) {
    // Agent proposals can be confirmed only by answering their own card with an exact ID.
    const proposal = questionId && session.workAssessment?.selection?.questionId === questionId;
    const run = proposal ? session.workAssessment : records[session.routingId];
    const selection = run?.selection;
    if (!selection || run.owner !== session.id || questionId && questionId !== selection.questionId) return null;
    if (!questionId && run.state === 'cancelled' && continuationRequest(answer ?? '')) return null;
    const request = run.requests[0];
    if (skip && !selection.targetId && run.state === 'selection_required' && expectedTurn === selection.turn) {
      if (proposal) {
        run.state = 'cancelled';
        request.phase = 'cancelled';
        sessions.expireQuestion(session.id, questionId, 'cancelled');
        checkpoint();
        return Promise.resolve(messageStatus({ run, request }));
      }
      return Promise.resolve(cancelMessage(request.message.sourceId, request.message.clientMessageId));
    }
    if (skip || (expectedTurn != null && expectedTurn !== selection.turn) || run.state === 'cancelled' || request.phase === 'cancelled') {
      fail(409, 'Вопрос о продолжении закрыт или относится к другому ходу');
    }
    const text = answer?.trim() ?? '';
    if (proposal && !selection.choices.some(item => item.sessionId === text)) fail(422, 'Выберите точный ID из карточки');
    const matches = selection.choices.filter((choice, index) => scope.sessionId === choice.sessionId || (scope.workRunId && scope.workRunId === choice.runId) ||
      (scope.taskId && choice.taskId && findTask(scope.taskId.toUpperCase())?.id === choice.taskId) ||
      text === choice.sessionId || text === choice.runId || text === choice.label || text === String(index + 1));
    let choice = matches.length === 1 ? matches[0] : null;
    const typedTarget = /^s_[0-9a-f]+$/i.test(text) ? { sessionId: text } :
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text) ? { workRunId: text } :
        findTask(text.toUpperCase()) ? { taskId: text } : {};
    const openTarget = !choice && selection.exactTargetRequired && !selection.targetId
      ? selectors('', { ...typedTarget, ...scope }) : null;
    const exactTarget = openTarget && Number(!!openTarget.runId) + Number(!!openTarget.sessionId) + openTarget.taskIds.length === 1
      ? openTarget : null;
    if (!choice && !exactTarget) fail(422, 'Укажите один вариант из вопроса или точный ID существующей работы');
    const answerMessage = messageRequest(answer, scope, delivery);
    const withAnswerReceipt = (status) => {
      if (answerMessage && status.routingStatus === 'routed' && !findMessage(answerMessage.sourceId, answerMessage.clientMessageId)) {
        const answerReceipt = { ...request, message: answerMessage, receiptId: request.message.clientMessageId };
        run.requests.push(answerReceipt);
        try { checkpoint(); } catch (error) { run.requests.pop(); throw error; }
        indexMessage(run, answerReceipt);
      }
      return status;
    };
    if (selection.targetId) {
      if (choice.sessionId !== selection.targetId) fail(409, 'Другая работа уже выбрана');
      const status = messageStatus({ run, request });
      if (questionId && status.routingStatus === 'unknown_delivery') fail(409, 'Передача не подтверждена. Проверьте выбранный чат перед повтором.');
      if (status.routingStatus === 'routed') {
        sessions.completeRouteQuestion(session.id, selection.questionId, choice.label ?? choice.title);
        if (!proposal) sessions.update(session.id, { workRoute: view(run) });
      }
      return Promise.resolve(withAnswerReceipt(status));
    }
    const other = choosing.get(run.id);
    const selectionKey = choice?.sessionId ?? digest(exactTarget);
    if (other) {
      if (other.targetId !== selectionKey) fail(409, 'Уже проверяется другой вариант');
      return other.result.then(withAnswerReceipt);
    }
    const result = Promise.resolve().then(async () => {
      const root = rootFor(session.cwd, session.workspaceId) ?? (proposal && workspace(session.workspaceId));
      if (!root || !sessions.messages(session.id).some((m) => m.id === selection.questionId && !m.question?.answered)) fail(409, 'Вопрос больше не открыт');
      const source = proposal && assessmentSource(session, false);
      if (proposal && source.id !== run.sourceMessageId) fail(409, 'Исходный запрос изменился');
      const sourceId = request.message.sourceId;
      const input = selection.displayText
        ? expandClipboard(selection.displayText, sourceId, sessions.attachmentsDir(sourceId)).text
        : proposal ? source.requestText : selection.input;
      const currentScope = selectors(referenceText(input, selection.displayText), selection.scope);
      const inRoot = (item) => !item.run || item.run.rootId === root.id || proposal && !root.kind;
      const resolved = exactTarget ? (await resolve({
        ...exactTarget, workspaceIds: [...new Set([...currentScope.workspaceIds, ...exactTarget.workspaceIds])],
      }, null)).filter(inRoot) : null;
      if (resolved && resolved.length !== 1) fail(422, 'По этому ID нет одной существующей работы в выбранной области');
      const candidate = resolved?.[0] ?? (proposal ? assessmentCandidates(session)
        : candidates({ ...currentScope, sessionId: choice.sessionId }, null, true))
        .find((item) => item.owner.id === choice.sessionId && inRoot(item));
      if (!choice) choice = { ...publicChoice(candidate), label: text || candidate.title };
      const workspaceIds = choice.workspaces.map((item) => item.id);
      if (!candidate || exactTarget && !candidate.ids.length || (candidate.run?.id ?? candidate.plan?.id ?? null) !== choice.runId ||
          candidate.ids.length !== workspaceIds.length || !workspaceIds.every((id) => candidate.ids.includes(id)) ||
          sessions.cliLive(choice.sessionId) || !await confirmedWorkspace(candidate)) {
        fail(409, 'Рабочее дерево выбранной работы больше не подтверждено');
      }
      if (exactTarget) selection.choices.push(choice);
      try {
        await runOpen(root, input, { approvalMode: proposal ? session.delegatedApprovalMode ?? session.approvalMode : session.approvalMode, selectedCandidate: candidate, answerMessage,
          choiceLabel: choice.label ?? choice.title },
        selection.scope, session, request.key, { run, request }, { clientMessageId: selection.clientMessageId, displayText: selection.displayText });
      } catch (error) {
        if (exactTarget && !selection.targetId) selection.choices.pop();
        throw error;
      }
      return messageStatus({ run, request });
    }).finally(() => choosing.delete(run.id));
    choosing.set(run.id, { targetId: selectionKey, result });
    return result;
  }

  function belongsToWorkspace(s, addressedRoot) {
    const ws = db.workspaces.find(w => w.id === s.workspaceId);
    if (!ws) return false;
    if (ws.kind === 'root') {
      const cwd = canonical(s.cwd);
      // Older root chats can predate routingId and atRoot. Only an exact address
      // can use the registered root ID and canonical path in place of that flag.
      const legacy = s.atRoot == null && !s.routingId && !s.parentId && !s.worktreePath &&
        addressedRoot?.kind === 'root' && addressedRoot.id === ws.id;
      return (!!s.atRoot || legacy) && !!cwd && cwd === canonical(ws.path);
    }
    if (isPlainProject(ws)) {
      const cwd = canonical(s.cwd);
      return !!cwd && samePath(cwd, ws.path) && !s.worktreePath && !localWorktree(cwd);
    }
    const actual = localWorktree(s.cwd);
    const repo = localWorktree(ws.path);
    return !!actual && !!repo && samePath(actual.commonDir, repo.commonDir) &&
      (!s.worktreePath || samePath(s.worktreePath, actual.root));
  }

  function assessmentSource(s, active = true, inspectTeam = false) {
    if (active && !smartEnabled(config, 'context')) fail(403, 'Контекстная оценка отключена');
    const run = s.routingId && records[s.routingId];
    const pinned = s.taskId && s.workRoute?.taskId === s.taskId && db.tasks.some(task =>
      task.id === s.taskId && !task.hidden && task.workspaceId === s.workspaceId && task.assigneeSessionId === s.id);
    if (sessions.find(s.id) !== s || s.parentId || s.virtual || s.archived || s.continuedTo || s.continuityRootId ||
        s.stopping || s.status === 'stopped' || s.interrupted || s.acpRecovery || s.startBlocked || s.investigationOnly ||
        s.plan || s.orchestrationPlan || plans().some(plan => plan.owner === s.id) || s.approvalMode === 'plan' ||
        s.workRoute?.state !== 'ready' || !inspectTeam && (config.orchestration?.strategy !== 'adaptive' || s.workRoute.preference !== 'adaptive') ||
        s.workRoute.executionMode === 'plan' || !belongsToWorkspace(s) ||
        (s.routingId ? !run || run.owner !== s.id || run.state !== 'ready' || !s.atRoot || !s.readOnly || s.role !== 'coordinator'
          : !workspace(s.workspaceId) || s.atRoot || s.readOnly || s.taskId && !pinned || s.origin ||
            !(s.role === 'solo' || s.role === 'coordinator' || s.role === 'worker' && pinned)) ||
        active && (!sessions.isRunning(s.id) || !sessions.mcpAttempt(s.id)?.id)) {
      fail(409, 'Нужен действующий запрос ведущего чата в автоматическом режиме');
    }
    const source = sessions.messages(s.id).findLast(m => m.kind === 'user' && m.from === 'user' && !m.answerTo);
    const receipt = source?.clientMessageId && sessions.readDelivery(s.id, source.clientMessageId)?.receipt;
    const input = source?.requestText ?? (pinned && source?.turn === 1 ? source.text : '');
    if (!source?.queueId || (source.turn !== s.turnCount && !sessions.continuesRequest?.(s, source)) || source.imported || !input.trim() ||
        source.requestText?.trimStart().startsWith('/') || s.queue?.some(item => item.from === 'user') ||
        source.clientMessageId && (receipt?.id !== source.queueId || receipt.state === 'cancelled')) {
      fail(409, 'Для оценки нужен последний исходный запрос пользователя без новых сообщений');
    }
    return source;
  }

  function assessmentCandidates(s) {
    const run = s.routingId && records[s.routingId];
    if (s.taskId || run?.targets?.length) return [];
    const root = run && rootFor(s.cwd, s.workspaceId);
    if (run && (!root || run.rootId !== root.id)) return [];
    const scope = new Set(!run ? [s.workspaceId] : run.workspaceIds.length ? run.workspaceIds :
      db.workspaces.filter(w => isWorkProject(w) && insidePath(root.path, w.path)).map(w => w.id));
    const mode = s.delegatedApprovalMode ?? s.approvalMode ?? config.agents[s.agent]?.approvalMode ?? 'default';
    const rank = value => FULL_ACCESS_MODES.includes(value) ? 3 : ['plan', 'default', 'auto-edit'].indexOf(value);
    return candidates({ taskIds: [], workspaceIds: [] }, null, true).filter(({ owner, ids, taskId, run: prior }) => {
      if (owner === s || !owner.turnCount || owner.continuedTo || owner.blindReview || owner.workflowVerifier ||
          owner.targetRepair || owner.sddParticipant || owner.acpRecovery || owner.interrupted || owner.stopping ||
          owner.status === 'stopped' || owner.startBlocked || owner.origin || owner.waitingFor || owner.queue?.length || sessions.cliLive(owner.id) ||
          !ids.length || !ids.every(id => scope.has(id)) || prior && owner.routingId && prior.id !== owner.routingId ||
          (owner.atRoot ? !root || owner.workspaceId !== root.id : !scope.has(owner.workspaceId))) return false;
      const task = taskId && findTask(taskId.toUpperCase());
      if (taskId && (!task || task.hidden || task.assigneeSessionId !== owner.id || task.workspaceId && !scope.has(task.workspaceId))) return false;
      const target = owner.delegatedApprovalMode ?? owner.approvalMode ?? config.agents[owner.agent]?.approvalMode ?? 'default';
      return mode === target || rank(target) >= 0 && rank(target) <= rank(mode);
    }).sort((a, b) => b.activity - a.activity).slice(0, 5).filter(row => belongsToWorkspace(row.owner));
  }

  function assessmentContext(session) {
    // A user-selected team needs the same original message for the plan. This
    // is a read, not permission to change the route with assess_work.
    const team = session.workRoute?.executionMode === 'team' && !session.workRoute.assessmentPending &&
      session.workRoute.preference === 'team' && config.orchestration?.strategy === 'team';
    const source = assessmentSource(session, true, team);
    if (team) return { sourceMessageId: source.id, sessionId: session.id, candidates: [], executionMode: 'team',
      next: session.workflow?.harness && session.nativeWorkflow?.phase !== 'implementing' ? 'workflow_prepare' : 'submit_plan' };
    if (session.routingId && session.workRoute.executionMode === 'team' && !session.workRoute.assessmentPending) {
      return { sourceMessageId: source.id, sessionId: session.id, candidates: [], executionMode: 'team', next: 'submit_plan' };
    }
    if (!session.workRoute.assessmentPending && session.workAssessment?.sourceMessageId !== source.id) {
      fail(409, 'Маршрут этого запроса уже определён');
    }
    return { sourceMessageId: source.id, sessionId: session.id,
      ...(session.taskId && { taskId: session.taskId }),
      workspaceIds: session.workRoute.workspaceIds,
      candidates: assessmentCandidates(session).map(item => publicChoice(item)) };
  }

  const inspectCheckout = limiter(3);
  // Capture only the offered checkout(s), never scan repositories on an ordinary input.
  async function checkoutBinding({ owner, ids, run, taskId, plan }) {
    const checks = await Promise.all(ids.map(id => inspectCheckout(async () => {
      const ws = workspace(id);
      const repo = await projectIdentity(ws);
      assertWorkspaceBinding(run, id, repo);
      const cwd = owner.workspaceId === id ? owner.worktreePath || owner.cwd : repo.tree;
      const actual = samePath(cwd, repo.tree) ? repo : await projectIdentity(ws, cwd);
      if (actual.repo !== repo.repo) fail(409, 'Рабочая копия больше не относится к проекту');
      if (repo.kind === 'plain') return [id, actual.tree, repo.repo];
      const [head, branch] = (await git(cwd, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])).stdout.trim().split(/\r?\n/);
      if (id === owner.workspaceId && owner.branch && branch !== owner.branch) fail(409, 'Сохранённая ветка изменилась');
      return [id, actual.tree, repo.repo, branch, head];
    })));
    return digest([owner.id, owner.turnCount, owner.agent, owner.approvalMode, owner.delegatedApprovalMode,
      owner.readOnly, owner.investigationOnly, taskId, run?.revision, plan?.revision, checks]);
  }

  async function assess(session, finding, args = {}, stillAuthorized) {
    const run = records[session?.routingId];
    const solo = args.delegation === 'solo';
    if (solo && (finding === 'independent_parts' || !args.source_message_id)) fail(400, 'Solo требует ID поручения и решение без делегирования');
    const semantic = args.source_message_id != null || args.action != null || args.target_session_id != null;
    if (!semantic) {
      if (session?.workAssessment && session.workAssessment.turn === session.turnCount && session.workAssessment.result.state !== 'ready') {
        fail(409, 'Сначала уточните, какую работу выполнять');
      }
      if (run && session && run.owner === session.id && run.assessment === finding) return view(run);
      if (!run || run.owner !== session.id || run.state !== 'ready' || run.preference !== 'adaptive' ||
          config.orchestration?.strategy !== 'adaptive' || !run.assessmentPending || plans().some(p => p.owner === session.id)) {
        fail(409, 'Уточнение стратегии доступно один раз до допуска плана');
      }
    }
    const choices = {
      answer: ['direct', 'solo', 'Координатор подтвердил, что достаточно ответа на чтение'],
      local_edit: ['inspect', 'solo', 'Координатор подтвердил одну связанную правку'],
      independent_parts: ['delegate', 'team', 'Координатор выявил независимые направления работы'],
    };
    if (!Object.hasOwn(choices, finding)) fail(400, 'Неизвестный результат оценки');
    const route = run ?? session.workRoute;
    let decision;
    if (semantic) {
      const source = assessmentSource(session);
      const lease = sessions.mcpAttempt(session.id).id;
      const action = args.action ?? 'new';
      const target = args.target_session_id === undefined && ['continue', 'rework'].includes(action)
        ? session.id : args.target_session_id;
      const currentParts = run && action === 'new' && finding === 'independent_parts' && !target && args.source_message_id == null;
      if (!currentParts && source.id !== args.source_message_id) fail(409, 'Оценка относится к другому сообщению');
      if (['continue', 'rework'].includes(action) !== !!target) fail(400, 'Для продолжения или доработки нужен точный ID чата');
      const previous = () => {
        const prior = session.workAssessment;
        if (prior?.sourceMessageId !== source.id) return null;
        if (prior.finding !== finding || prior.action !== action || prior.targetSessionId !== target || !!prior.solo !== solo) fail(409, 'Запрос уже оценён иначе');
        return prior.result;
      };
      const saved = previous();
      if (saved) return saved;
      if (run && route.executionMode === 'team' && !route.assessmentPending && !route.assessment &&
          finding === 'independent_parts' && action === 'new') return view(run);
      if (!route.assessmentPending || session.waitingFor || session.openQuestionCount) fail(409, 'Оценка объёма сейчас недоступна');
      decision = { sourceMessageId: source.id, action, finding, targetSessionId: target, turn: session.turnCount, ...(solo && { solo }) };
      if (action === 'clarify' || target && target !== session.id) {
        const candidates = assessmentCandidates(session).filter(row => !target || row.owner.id === target);
        if (target && !candidates.length) fail(409, 'В выбранной области нет такого допустимого продолжения');
        if (!candidates.length || sessions.autonomy(session) === 'no_questions') {
          decision.result = { state: 'unresolved', sourceMessageId: source.id, action };
        } else {
          const choices = await Promise.all(candidates.map(async candidate => ({
            ...publicChoice(candidate), binding: await checkoutBinding(candidate),
          })));
          if (stillAuthorized && !stillAuthorized() || assessmentSource(session).id !== source.id ||
              sessions.mcpAttempt(session.id).id !== lease) fail(409, 'Попытка оценки завершена');
          const concurrent = previous();
          if (concurrent) return concurrent;
          const current = assessmentCandidates(session);
          if (!route.assessmentPending || sessions.autonomy(session) === 'no_questions' ||
              choices.some(item => !current.some(row => row.owner.id === item.sessionId))) fail(409, 'Область оценки изменилась');
          const question = sessions.openQuestion(session.id, action === 'rework' ? 'Где выполнить доработку?' : 'Какую работу продолжить?',
            choices.map(item => ({ label: item.title, value: item.sessionId,
              description: [...item.workspaces.map(w => w.name), item.sessionId].join(' · ') })),
            { source: 'routing', optional: true });
          const clientMessageId = randomUUID();
          Object.assign(decision, { id: randomUUID(), owner: session.id, revision: 1, state: 'selection_required', strategy: 'inspect',
            workspaceIds: route.workspaceIds, selection: { questionId: question.id, turn: question.turn, choices, action, scope: {},
              displayText: source.displayText, clientMessageId },
            requests: [{ key: digest([session.id, clientMessageId]), kind: 'inspect', revision: 1, message: { sourceId: session.id, clientMessageId } }] });
          decision.result = { state: decision.state, questionId: question.id, sourceMessageId: source.id, action };
        }
        route.assessmentPending = false;
        sessions.update(session.id, { workAssessment: decision, workRoute: run ? view(run) : route });
        checkpoint();
        return decision.result;
      }
    }
    const apply = () => {
      if (stillAuthorized && !stillAuthorized()) fail(409, 'Попытка оценки завершена');
      [route.strategy, route.executionMode, route.reason] = choices[finding];
      route.assessment = finding;
      route.assessmentPending = false;
      const result = run ? view(run) : { ...route };
      if (decision) decision.result = result;
      sessions.update(session.id, { workRoute: result, ...(decision && { workAssessment: decision }),
        ...(!run && route.executionMode === 'team' && { role: 'coordinator' }) });
      checkpoint();
      return result;
    };
    return !run && session.role === 'worker' && finding === 'independent_parts'
      ? sessions.withWorkerWait(session.id, apply, { mayLead: true }) : apply();
  }

  function writerApproval(session, workspaceId) {
    const run = records[session.routingId];
    if (config.orchestration?.strategy === 'plan' || run?.owner !== session.id || run.state !== 'ready' || run.strategy === 'direct' ||
        (run.workspaceIds.length && !run.workspaceIds.includes(workspaceId))) return null;
    return session.delegatedApprovalMode ?? routedApprovalMode(session.approvalMode);
  }

  function authorizePlan(session, nodes) {
    const run = records[session.routingId];
    if (!run || run.owner !== session.id || run.state !== 'ready' || run.strategy === 'direct') fail(409, 'Маршрут не допускает запуск плана');
    if (session.approvalMode === 'plan' && nodes.some((node) => node.access === 'write')) fail(409, 'Режим plan допускает только узлы чтения');
    if (run.workspaceIds.length && nodes.some((node) => !run.workspaceIds.includes(node.workspaceId))) fail(409, 'Узел вне подтверждённой области WorkRun');
    return run;
  }

  function reflectPlan(session, plan) {
    const run = records[session.routingId];
    if (!run) return;
    if (plan.nodes.some((node) => node.access === 'write')) run.strategy = 'delegate';
    run.assessmentPending = false;
    run.executionMode = config.orchestration?.strategy === 'plan' || session.approvalMode === 'plan' ? 'plan'
      : config.orchestration?.strategy === 'solo' || plan.nodes.length === 1 ? 'solo' : 'team';
    run.reason = run.executionMode === 'plan' ? 'План допускает только чтение'
      : run.executionMode === 'solo' ? 'Принят план для последовательного исполнения'
        : 'Принят командный план. Запуск узлов зависит от готовности их предшественников';
    run.planRevision = plan.revision;
    sessions.update(session.id, { workRoute: view(run) });
    checkpoint();
  }

  return { rootFor, open, choose, replayMessage, readMessage, cancelMessage, selectsContinuation, assessmentContext, assess, authorizePlan, writerApproval, reflectPlan, inspect: (id) => {
    const run = Object.hasOwn(records, id) ? records[id] : null;
    const plan = run && plans().find((item) => item.owner === run.owner);
    const protectedCoordinator = !!run && sessions.find(run.owner)?.routingId === run.id;
    return run ? { ...view(run), requests: run.requests.slice(-12).map(({ revision, kind, at }) => ({ revision, kind, at })), candidates: run.candidates ?? [], capabilities: { harnessAdmission: protectedCoordinator, cliExclusionsConfigured: protectedCoordinator, liveProviderVerified: false, osIsolation: false }, reconciliation: run.lastReconciliation ?? null,
      plan: plan ? { id: plan.id, revision: plan.revision, ...(plan.targets ? { targets: plan.targets } : {}), settledAt: plan.settledAt ?? null, nodes: plan.nodes.map((node) => ({
        id: node.id, taskId: node.taskId ?? null, workspaceId: node.workspaceId, state: node.state, sessionId: node.sessionId ?? null, attemptRevision: node.attemptRevision ?? null,
        remaining: node.state === 'accepted' ? [] : node.acceptance, accepted: node.state === 'accepted' ? node.acceptance : [],
        invalidated: run.lastReconciliation?.planRevision === plan.revision && run.lastReconciliation.invalidated.includes(node.id),
        checkpoints: (node.evidence?.candidates ?? []).map(({ cwd, head, fingerprint }) => ({ cwd, head, fingerprint })),
        reason: node.reason ?? null,
      })) } : null } : null;
  } };
}
