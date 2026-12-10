import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { git } from './git.js';
import { deliveryHash, deliveryKey } from './delivery.js';
import { FULL_ACCESS_MODES, routedApprovalMode } from './launchers.js';
import { candidateEvidence } from './orchestration-evidence.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const CONTINUE = /^(?:продолж(?:и|аем|ить)|возобнов(?:и|ить)|доработ(?:ай|ать)|resume|continue)(?=$|\s|[,.:!?])/iu;
export const fullTaskCommand = (text) => /^\/full-task(?:-harness)?(?=$|\s)/i.test(text.trim());
const question = (text) => /^(?:что|где|почему|зачем|кто|когда|сколько|како[йея]|как\s+(?:работает|устроен[ао]?|найти)|what|where|why|who|when|how\s+does)(?=\s)/iu.test(text) && /\?\s*$/.test(text) && !/\n\s*\S/.test(text);
const keyPattern = /(?<![\p{L}\p{N}_-])[A-Za-z][A-Za-z0-9_]*-\d+(?![\p{L}\p{N}_-])/gu;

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

export function createWorkRouting({ store, sessions, config }) {
  const { db } = store;
  const records = db.workRuns ||= {};
  const plans = () => Object.values(db.orchestrationPlans ?? {});
  const workspace = (id) => db.workspaces.find((entry) => entry.id === id && entry.isGit && !entry.kind);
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
  const selectsContinuation = (input, scope = {}) => CONTINUE.test(input.trim()) || !!(scope.workRunId || scope.sessionId)
    || /(?:^|\s)(?:run_id|plan_id|session_id)\s*[:=]/iu.test(input);
  const view = (run) => ({
    id: run.id, strategy: run.strategy, reason: run.reason, state: run.state, revision: run.revision,
    taskId: run.taskId, workspaceIds: run.workspaceIds, planId: plans().find((plan) => plan.owner === run.owner)?.id ?? null,
  });

  function configureAgent(options) {
    const selected = options.agent || config.defaultAgent;
    const available = (id) => config.agents[id]?.enabled !== false && ['gigacode', 'mock'].includes(config.agents[id]?.launcher);
    const agent = available(selected) ? selected
      : Object.keys(config.agents).find((id) => available(id) && config.agents[id].launcher === 'gigacode');
    if (!agent) fail(409, 'Для маршрутизации из общей папки нужен настроенный GigaCode');
    const { agentCfg } = sessions.resolveAgent(agent);
    const requested = options.approvalMode ?? agentCfg.approvalMode ?? 'default';
    const approvalMode = routedApprovalMode(requested);
    if (agentCfg.approvalModes?.length && !agentCfg.approvalModes.includes(approvalMode)) {
      fail(409, 'У координатора нет совместимого ограниченного режима');
    }
    return { agent, approvalMode };
  }

  function selectors(input, scope) {
    const read = (label) => new RegExp(`(?:^|\\s)(?:${label})\\s*[:=]\\s*([\\w-]+)(?=$|[\\s,.;!?])`, 'iu').exec(input)?.[1];
    const taskIds = [...new Set((input.match(keyPattern) ?? []).map((key) => key.toUpperCase()))];
    const labeledTask = read('task_id');
    const exactRun = CONTINUE.test(input) ? /(?<![\w-])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\w-])/i.exec(input)?.[0] : null;
    const exactSession = CONTINUE.test(input) ? /(?<![\w-])s_[0-9a-f]+(?![\w-])/i.exec(input)?.[0] : null;
    return {
      runId: scope.workRunId ?? read('run_id|plan_id') ?? exactRun,
      sessionId: scope.sessionId ?? read('session_id') ?? exactSession,
      taskIds: scope.taskId || labeledTask ? [(scope.taskId ?? labeledTask).toUpperCase()] : exactRun || exactSession ? [] : taskIds,
      workspaceIds: [...new Set([...(scope.workspaceIds ?? []), ...[...input.matchAll(/(?:^|\s)(?:repo_id|workspace_id)\s*[:=]\s*(w_[\w-]+)(?=$|[\s,.;!?])/giu)].map((hit) => hit[1])])],
      worktree: scope.worktree ?? /(?:^|\s)worktree\s*[:=]\s*"([^"]+)"/iu.exec(input)?.[1],
    };
  }

  function candidates(ref, current) {
    const wanted = ref.taskIds.map(findTask);
    if (wanted.some((task) => !task) || ref.taskIds.length > 1 || ref.workspaceIds.some((id) => !workspace(id))) return [];
    const task = wanted[0];
    const grouped = new Map();
    const add = (owner, run, plan) => {
      if (!owner || owner.archived || owner.virtual || owner.continuityRootId || owner.kind !== 'chat' || run?.state === 'selection_required') return;
      const taskId = run?.taskId ?? owner.taskId ?? null;
      if (ref.runId && run?.id !== ref.runId && plan?.id !== ref.runId) return;
      if (ref.sessionId && owner.id !== ref.sessionId && !plan?.nodes.some((node) => node.sessionId === ref.sessionId)) return;
      if (task && task.id !== taskId && !plan?.nodes.some((node) => node.taskId === task.id)) return;
      const related = db.sessions.filter((s) => s.id === owner.id || s.parentId === owner.id || s.plan?.planId === plan?.id && !!plan);
      const trees = [...new Set([...related.map((s) => s.worktreePath || s.cwd), ...(task?.worktrees ?? []).map((tree) => tree.path)].filter(Boolean))];
      const ids = [...new Set([...(run?.workspaceIds ?? []), ...related.map((s) => s.workspaceId), ...(plan?.nodes ?? []).map((node) => node.workspaceId)].filter((id) => workspace(id)))];
      if (!ref.workspaceIds.every((id) => ids.includes(id))) return;
      grouped.set(owner.id, { owner, run, plan, taskId, ids, trees });
    };
    for (const run of Object.values(records)) if (run.owner) add(sessions.find(run.owner), run, plans().find((plan) => plan.owner === run.owner));
    for (const plan of plans()) if (!grouped.has(plan.owner)) add(sessions.find(plan.owner), null, plan);
    const explicit = ref.sessionId ? sessions.find(ref.sessionId) : task ? sessions.find(task.assigneeSessionId) : current?.routingId ? current : null;
    if (explicit && !explicit.plan && !grouped.has(explicit.id)) add(explicit, records[explicit.routingId], plans().find((plan) => plan.owner === explicit.id));
    if (ref.worktree && !ref.runId && !ref.sessionId) {
      const tree = canonical(ref.worktree);
      if (tree) for (const owner of db.sessions) {
        if (!owner.parentId && canonical(owner.worktreePath || owner.cwd) === tree && !grouped.has(owner.id)) add(owner, null, null);
      }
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
      const repos = await Promise.all(ref.workspaceIds.map((id) => gitIdentity(workspace(id)?.path).catch(() => null)));
      if (repos.some((identity) => !identity)) return [];
      const checked = await Promise.all(found.slice(0, 32).map(async (candidate) => {
        const identities = await Promise.all(candidate.trees.slice(0, 16).map((cwd) => gitIdentity(cwd).catch(() => null)));
        return (!expectedTree || identities.some((identity) => identity?.tree === expectedTree.tree && identity.repo === expectedTree.repo))
          && repos.every((repo) => identities.some((identity) => identity?.repo === repo.repo) ||
            Object.values(candidate.run?.workspaceBindings ?? {}).some((identity) => identity.repo === repo.repo));
      }));
      if (found.length > 32) return found.slice(0, 2); // too many candidates to confirm automatically
      found = found.filter((_, i) => checked[i]);
    }
    return found;
  }

  const pending = new Map();
  function messageRequest(input, scope, delivery) {
    if (delivery?.clientMessageId == null) return null;
    deliveryKey(delivery.clientMessageId);
    if (delivery.deliveryMode && !['queue', 'steer'].includes(delivery.deliveryMode)) fail(400, 'deliveryMode: нужно queue или steer');
    return { sourceId: sessions.continuityId(delivery.sourceId), clientMessageId: delivery.clientMessageId,
      hash: digest([deliveryHash(input, delivery.cut, delivery.deliveryMode ?? 'queue'), scope, ...(delivery.force ? [true] : [])]) };
  }

  function findMessage(sourceId, id) {
    deliveryKey(id);
    const canonical = sessions.continuityId(sourceId);
    for (const run of Object.values(records)) {
      const request = run.requests.find((item) => item.message?.clientMessageId === id &&
        sessions.continuityId(item.message.sourceId) === canonical);
      if (request) return { run, request };
    }
    return null;
  }

  function messageStatus({ run, request }) {
    const owner = request.targetId ?? run.owner;
    const sessionId = sessions.continuityId(owner ?? request.message.sourceId);
    const routing = { ...view(run), strategy: request.kind, revision: request.revision };
    const result = { sessionId, routing, queued: false };
    if (request.phase === 'cancelled' || request.phase === 'rejected') return { ...result, routingStatus: request.phase };
    if (request.phase === 'pending') return { ...result, routingStatus: pending.has(request.key) ? 'pending' : 'interrupted' };
    if (!request.deliveryExpected) return { ...result, routingStatus: request.kind === 'reuse' ? 'routed' : 'selection_required' };
    const receipt = request.bound && sessions.readDelivery(sessionId, request.message.clientMessageId, request.key);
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
      sessions.cancelDelivery(current.sessionId, id, record.request.key);
      return messageStatus(record);
    }
    const previous = record.request.phase;
    const state = record.run.state;
    record.request.phase = 'cancelled';
    if (!record.run.owner) record.run.state = 'cancelled';
    try { checkpoint(); } catch (error) {
      record.request.phase = previous;
      record.run.state = state;
      throw error;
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

  function bindMessage(admission, run, session, kind, expected) {
    const request = {
      key: admission.request.key, revision: run.revision, kind, at: Date.now(),
      message: admission.request.message, targetId: session.id, deliveryExpected: expected, bound: true,
    };
    run.requests.push(request);
    delete records[admission.run.id];
    try { checkpoint(); } catch (error) {
      run.requests.pop();
      records[admission.run.id] = admission.run;
      throw error;
    }
  }

  function open(root, input, options = {}, scope = {}, current = null, delivery = {}) {
    const message = messageRequest(input, scope, delivery);
    const key = message ? digest([message.sourceId, message.clientMessageId])
      : digest([root.id, input.trim(), options.agent ?? current?.agent ?? null, options.model ?? null, options.approvalMode ?? null, scope, ...(options.startTask ? ['task-intent'] : options.workflow ? [options.workflow.hash] : [])]);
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
      admission = { run, request };
    }
    const result = Promise.resolve().then(async () => {
      try {
        return await runOpen(root, input.trim(), options, scope, current, key, admission, delivery);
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

  async function runOpen(root, input, options, scope, current, key, admission, delivery) {
    const cancelled = () => admission?.request.phase === 'cancelled';
    const cancelledResult = () => ({ session: sessions.get(admission.request.message.sourceId), routing: view(admission.run) });
    if (cancelled()) return cancelledResult();
    const duplicate = !admission && Object.values(records).find((run) => run.requests.some((request) => request.key === key));
    if (duplicate) {
      const session = sessions.find(duplicate.owner);
      if (!session || session.archived) fail(409, 'Предыдущий запрос сохранён, но его чат недоступен. Укажите точный ID продолжения.');
      return { session, routing: { ...view(duplicate), strategy: duplicate.requests.find((item) => item.key === key).kind }, duplicate: true };
    }

    if (options.startTask) {
      const run = { id: randomUUID(), rootId: root.id, owner: null, strategy: 'reuse', reason: 'Найден маршрут задачи', state: 'ready', revision: 1, workspaceIds: [], requests: [] };
      let deliveryResult;
      const result = await options.startTask({ cancelled, send: (session, executionText) => {
        if (cancelled()) fail(409, 'Передача задачи отменена');
        run.owner = session.id;
        run.taskId = session.taskId;
        records[run.id] = run;
        if (admission) bindMessage(admission, run, session, 'reuse', true);
        else { run.requests.push({ key, kind: 'reuse', revision: 1, at: Date.now() }); checkpoint(); }
        deliveryResult = sessions.deliver(session.id, { ...delivery, routeKey: admission?.request.key, from: 'user', text: options.originalText ?? input, executionText });
      } });
      if (cancelled()) return cancelledResult();
      if (!run.owner) {
        run.owner = result.session.id;
        run.taskId = result.session.taskId;
        records[run.id] = run;
        if (admission) bindMessage(admission, run, result.session, 'reuse', false);
        else { run.requests.push({ key, kind: 'reuse', revision: 1, at: Date.now() }); checkpoint(); }
      }
      return { session: result.session, delivery: deliveryResult, routing: view(run) };
    }
    const ref = selectors(input, scope);
    if (options.ignoreImplicitTask && !scope.taskId) ref.taskIds = [];
    const task = ref.taskIds.length === 1 ? findTask(ref.taskIds[0]) : null;
    const knownWork = task && (task.assigneeSessionId || plans().some((plan) => plan.nodes.some((node) => node.taskId === task.id)));
    if (!ref.workspaceIds.length && workspace(task?.workspaceId)) ref.workspaceIds.push(task.workspaceId);
    const resuming = selectsContinuation(input, scope) || !!ref.runId || !!ref.sessionId || !!knownWork || !!ref.worktree || current?.workRoute?.state === 'selection_required';
    const found = resuming ? await resolve(ref, current) : [];
    if (cancelled()) return cancelledResult();
    if (found.length === 1) {
      const { owner, run, taskId, ids, plan } = found[0];
      if (sessions.cliLive(owner.id)) fail(409, 'Существующий чат занят внешним CLI');
      const reuse = run ?? { id: randomUUID(), rootId: root.id, owner: owner.id, taskId, workspaceIds: ids,
        strategy: 'reuse', reason: plan ? 'Совпали точные сведения принятого плана' : 'Подтверждён существующий исполнитель', state: 'ready', revision: 1, requests: [] };
      const last = reuse.revision;
      const planRevision = plan?.revision ?? null;
      const invalid = await Promise.all((plan?.nodes ?? []).filter((node) => node.state === 'accepted' && node.access === 'write').map(async (node) => {
        for (const source of node.evidence?.candidates ?? []) {
          const snapshot = await candidateEvidence(source.cwd, config.git?.excludeFromCommit).catch(() => null);
          if (snapshot?.fingerprint !== source.fingerprint) return node.id;
        }
        return null;
      }));
      const invalidated = invalid.filter(Boolean);
      if (cancelled()) return cancelledResult();
      if (sessions.find(owner.id) !== owner || owner.archived || owner.continuityRootId || sessions.cliLive(owner.id)) fail(409, 'Чат назначения изменился во время выбора');
      const ownerMode = owner.approvalMode ?? config.agents[owner.agent]?.approvalMode ?? 'default';
      const requested = options.approvalMode;
      if ((requested === 'plan' && ownerMode !== 'plan') ||
          (requested === 'default' && (ownerMode === 'auto-edit' || FULL_ACCESS_MODES.includes(ownerMode)))) {
        fail(409, 'У выбранного чата более широкий режим доступа; смените его перед продолжением');
      }
      if (admission && sessions.readDelivery(owner.id, delivery.clientMessageId)) fail(409, 'ID уже принадлежит другой доставке');
      records[reuse.id] = reuse;
      if (run) reuse.revision++;
      if (reuse.revision === last + Number(!!run) && planRevision === (plan?.revision ?? null)) reuse.lastReconciliation = { revision: reuse.revision, planRevision, at: Date.now(), invalidated };
      if (admission) bindMessage(admission, reuse, owner, 'reuse', true);
      else {
        reuse.requests.push({ key, revision: reuse.revision, kind: 'reuse', at: Date.now() });
        checkpoint();
      }
      const continuation = plan ? `[harness] Продолжение принятого плана ${plan.id}, ревизия ${plan.revision}. Сохрани состояние узлов и принятые критерии. Сверь plan_status; действующие попытки продолжаются.`
        : '[harness] Продолжение существующего чата. Сохрани назначение, рабочее дерево и подтверждённые результаты.';
      const drift = invalidated.length ? `\nСнимки изменились: ${invalidated.join(', ')}. Старое подтверждение относится только к сохранённому снимку.` : '';
      const sent = sessions.deliver(owner.id, { ...delivery, routeKey: admission?.request.key, from: 'user', text: `${continuation}${drift}\n\n${input}` });
      checkpoint();
      return { session: owner, routing: { ...view(reuse), strategy: 'reuse' }, delivery: sent };
    }

    const unknownWorkspace = ref.workspaceIds.some((id) => !workspace(id));
    const simple = !options.workflow && question(input) && !task && !ref.workspaceIds.length && !ref.worktree && !scope.taskId;
    const unresolvedScope = !simple && (ref.taskIds.length > 1 || unknownWorkspace || !!ref.worktree || (ref.taskIds.length === 1 && !task));
    const reason = found.length > 1 ? 'Несколько совпадений; нужен точный run_id, task_id или worktree'
      : resuming ? 'Связь с существующей работой не подтверждена; нужен точный ID'
        : unresolvedScope ? 'Область задачи не подтверждена'
          : ref.workspaceIds.length > 1 ? 'Задание явно охватывает несколько зарегистрированных репозиториев'
            : simple ? 'Обычный вопрос без подтверждённой области записи' : 'Сначала нужна проверка цели и репозитория';
    const blocked = resuming || unresolvedScope;
    const strategy = !blocked && ref.workspaceIds.length > 1 ? 'delegate' : !blocked && simple ? 'direct' : 'inspect';
    const agentOptions = blocked ? {} : configureAgent({ ...options, agent: options.agent ?? current?.agent });
    const bindings = blocked ? {} : Object.fromEntries(await Promise.all(ref.workspaceIds.map(async (id) => [id, await gitIdentity(workspace(id).path)])));
    if (cancelled()) return cancelledResult();
    const run = { id: randomUUID(), rootId: root.id, owner: null, taskId: ref.taskIds.length === 1 ? findTask(ref.taskIds[0])?.id ?? null : null,
      workspaceIds: ref.workspaceIds.filter((id) => workspace(id)), workspaceBindings: bindings, strategy, reason, state: blocked ? 'selection_required' : 'ready', revision: 1,
      candidates: found.map(({ owner, run, plan, taskId }) => ({ sessionId: owner.id, runId: run?.id ?? plan?.id ?? null, taskId })),
      requests: admission ? [] : [{ key, revision: 1, kind: strategy, at: Date.now() }] };
    const canAttach = current && !current.turnCount && (!current.routingId || current.workRoute?.state === 'selection_required');
    const session = canAttach ? current : await sessions.create({ ...options, ...agentOptions, kind: 'chat', cwd: root.path, workspaceId: root.id, role: 'coordinator', atRoot: true, prompt: undefined });
    if (cancelled()) {
      if (!canAttach) sessions.remove(session.id);
      return cancelledResult();
    }
    if (admission && !blocked && sessions.readDelivery(session.id, delivery.clientMessageId)) fail(409, 'ID уже принадлежит другой доставке');
    if (!blocked && canAttach && current.agent !== agentOptions.agent) fail(409, 'Создайте задание через GigaCode в общей папке');
    records[run.id] = run;
    run.owner = session.id;
    if (admission) bindMessage(admission, run, session, strategy, !blocked);
    sessions.update(session.id, { ...(task && !blocked ? { taskId: task.id } : {}), ...(options.workflow ? { workflow: options.workflow } : {}), role: 'coordinator', atRoot: true, readOnly: true, approvalMode: agentOptions.approvalMode ?? session.approvalMode ?? 'default', routingId: run.id, workRoute: view(run) });
    checkpoint();
    if (!blocked && strategy !== 'direct') sessions.note(session.id, `WorkRun ${run.id}. ${reason}.`);
    let sent;
    if (blocked) {
      const list = run.candidates.map((item) => item.runId || item.sessionId).join(', ');
      sessions.note(session.id, `${reason}.${list ? ` Подходят: ${list}.` : ''}`);
    } else {
      sent = sessions.deliver(session.id, { ...delivery, routeKey: admission?.request.key, from: 'user', text: strategy === 'direct' ? input : options.prompt ?? input });
    }
    checkpoint();
    return { session, routing: view(run), delivery: sent };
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
    run.planRevision = plan.revision;
    sessions.update(session.id, { workRoute: view(run) });
    checkpoint();
  }

  return { rootFor, open, replayMessage, readMessage, cancelMessage, selectsContinuation, authorizePlan, reflectPlan, inspect: (id) => {
    const run = Object.hasOwn(records, id) ? records[id] : null;
    const plan = run && plans().find((item) => item.owner === run.owner);
    const protectedCoordinator = !!run && sessions.find(run.owner)?.routingId === run.id;
    return run ? { ...view(run), requests: run.requests.slice(-12).map(({ revision, kind, at }) => ({ revision, kind, at })), candidates: run.candidates ?? [], capabilities: { harnessAdmission: protectedCoordinator, cliExclusionsConfigured: protectedCoordinator, liveProviderVerified: false, osIsolation: false }, reconciliation: run.lastReconciliation ?? null,
      plan: plan ? { id: plan.id, revision: plan.revision, settledAt: plan.settledAt ?? null, nodes: plan.nodes.map((node) => ({
        id: node.id, state: node.state, sessionId: node.sessionId ?? null, attemptRevision: node.attemptRevision ?? null,
        remaining: node.state === 'accepted' ? [] : node.acceptance, accepted: node.state === 'accepted' ? node.acceptance : [],
        invalidated: run.lastReconciliation?.planRevision === plan.revision && run.lastReconciliation.invalidated.includes(node.id),
        checkpoints: (node.evidence?.candidates ?? []).map(({ cwd, head, fingerprint }) => ({ cwd, head, fingerprint })),
        reason: node.reason ?? null,
      })) } : null } : null;
  } };
}
