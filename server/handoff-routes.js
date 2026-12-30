import { samePath } from './workspace-paths.js';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { checkLaunchAutonomy, originalRequestBlock, titleFrom } from './sessions.js';
import { investigationRequest, investigationTaskContext, prepareTextWorkflow, turnBriefIntent, workControlIntent } from './workflow-intent.js';
import { configuredTaskKey, exactTaskIntent, leadingTaskLink, nativeTemplate, taskContextKey, taskLinkReadOnly } from './task-intent.js';
import { fullTaskCommand, isWorkProject } from './work-routing.js';
import { render } from './orchestration.js';
import { DEFAULT_TASK_PROMPT, effectiveTaskPromptTemplate } from './orchestration-templates.js';
import { launchers } from './launchers.js';
import { codeHints, hintsLine, localCopyOf } from './hints.js';
import { targetRequest, resolveTargetPlan } from './releases.js';
import { jobStep } from './jobs.js';
import { importIssue, readIssueSnapshot, urlsIn } from './integrations/tasks.js';
import { fillTemplate } from './integrations/pr.js';
import { check, fail, pick, notGarbled } from './route-validation.js';
import { registerReleaseRoutes } from './release-routes.js';

export function registerHandoffRoutes({ route, config, store, tasks, sessions, routing, orch, projectSettings, getWs, mcp, tracker }) {
  const { db } = store;
  const { trackerOnStart } = tracker;
  const {
    planReleases, targetsOf, gitRepos, releasePatch, targetNotes, askRelease, startReleaseTask,
    releaseScopeTask, openReleaseInput, answerReleaseProposal, proposeReleaseTargets, inspectTargets,
  } = registerReleaseRoutes({ route, config, store, tasks, sessions, routing, orch, projectSettings, getWs, existingTask, trackerOnStart });

  const workScope = (body) => {
    const scope = pick(check(body, { workRunId: 'string?', taskId: 'string?', sessionId: 'string?', workspaceIds: 'array?', worktree: 'string?' }),
      ['workRunId', 'taskId', 'sessionId', 'workspaceIds', 'worktree']);
    if (scope.workspaceIds && (scope.workspaceIds.length > 16 || scope.workspaceIds.some((id) => typeof id !== 'string'))) fail(400, 'workspaceIds: нужен список ID репозиториев');
    return scope;
  };
  route('GET', '/api/work-runs/:id', ({ params }) => routing.inspect(params.id) ?? fail(404, 'WorkRun не найден'));
  /**
   * «Передать агенту»: one input. A tracker key/link (and a working tracker) → that task, started at the projects root
   * (jumped when its worker already runs); anything else → a chat at the projects root with freePromptTemplate.
   */
  async function handoff({ body, initial, confirmed, directSubmission }) {
    const { manualSend } = check(body, { input: 'string', notes: 'string?', agent: 'string?', approvalMode: 'string?', model: 'string?', targets: 'array?', dryRun: 'boolean?', workspaceId: 'string?', manualSend: 'boolean?' });
    notGarbled(body.input, body.notes);
    checkLaunchAutonomy(body.autonomy);
    const launch = pick(body, ['agent', 'model', 'approvalMode', 'autonomy']);
    if (body.requestId != null && (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId))) {
      fail(400, 'Некорректный идентификатор запроса');
    }
    const explicit = targetsOf(body.targets); // the UI's chips override what the text says
    const input = body.input.trim() || fail(400, 'нужен текст или ссылка на задачу');
    if ('taskIds' in body) {
      const ids = body.taskIds;
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !/^T-\d+$/.test(id)) ||
          new Set(ids).size !== ids.length) fail(400, 'Нужны уникальные локальные ID карточек');
      const scope = workScope(body);
      if (initial || explicit?.length || body.dryRun || scope.workRunId || scope.sessionId || scope.taskId || scope.worktree) fail(400, 'Несовместимые параметры групповой передачи');
      const selected = ids.map(id => tasks.get(id));
      const requested = body.workspaceId && (db.workspaces.find(w => w.id === body.workspaceId) || fail(404, 'Проект не найден'));
      const workspaces = new Set(db.workspaces.filter(w => isWorkProject(w) && (!scope.workspaceIds?.length || scope.workspaceIds.includes(w.id)) &&
        (!requested || requested.kind === 'root' || requested.id === w.id)).map(w => w.id));
      if (selected.some(task => task.hidden || !workspaces.has(task.workspaceId))) fail(409, 'Каждой карточке нужен доступный проект в выбранной области');
      const where = requested || db.workspaces.find(w => w.kind === 'root') || db.workspaces.find(w => selected.some(task => task.workspaceId === w.id));
      return { ...(await routing.open(where, [body.input, body.notes].filter(Boolean).join('\n\n'),
        { ...launch, userRequest: true },
        { taskIds: ids, workspaceIds: [...new Set(selected.map(t => t.workspaceId))] })), task: null };
    }
    // where the agent starts: the projects folder; without one, the project picked (or the only one) — not everyone keeps
    // all projects in one folder
    const repos = db.workspaces.filter((w) => !w.kind);
    const root = (body.workspaceId && (db.workspaces.find((w) => w.id === body.workspaceId) || fail(404, `проект ${body.workspaceId} не найден`)))
      || db.workspaces.find((w) => w.kind === 'root') || (repos.length === 1 ? repos[0] : null)
      || fail(400, repos.length ? 'Выберите проект, в котором работать агенту' : 'Откройте проект или укажите папку с проектами');
    const atRoot = root.kind === 'root';
    const location = atRoot ? 'root' : 'repo';
    const agent = body.agent || config.defaultAgent;
    const agentCfg = config.agents[agent] || fail(400, `неизвестный агент «${agent}»`);
    const original = [body.input, body.notes].filter((value) => value?.trim()).join('\n\n');
    const extraNotes = body.notes?.trim() || '';
    const address = extraNotes ? input + '\n\n' + extraNotes : input;
    const tracker = config.integrations.tasks;
    const readOnly = !initial && taskLinkReadOnly(address, tracker?.urlTemplate, tracker?.enabled);
    const flow = initial ? null : prepareTextWorkflow({ config, opts: body, text: input, cwd: root.path,
      root: atRoot ? root : null, workspaces: db.workspaces });
    const prepared = flow?.workflow.intent === 'draft-sdd' || !readOnly ? flow : null;
    // A link pasted into a composer supplies context. A direct API handoff still assigns the card.
    const contextLink = manualSend && !explicit?.length && leadingTaskLink(address, tracker?.urlTemplate);
    const taskRequest = initial?.target || (!contextLink && prepared?.workflow.intent !== 'draft-sdd' &&
      exactTaskIntent(address, tracker?.urlTemplate, existingTask, true, tracker?.enabled));
    const ref = taskRequest?.ref;
    const preserveOriginal = !ref && (workControlIntent(input) === 'status' || turnBriefIntent(input) === 'remaining');
    const known = ref && (existingTask(ref) || existingTask(taskRequest.key));
    const owner = known?.assigneeSessionId && sessions.find(known.assigneeSessionId);
    if (!atRoot && known?.workspaceId && known.workspaceId !== root.id && (!owner || owner.archived) && !confirmed) {
      fail(409, 'Задача закреплена за другим проектом. Укажите проект карточки.');
    }
    const readLink = !ref && /https?:\/\//i.test(input);
    const taskNotes = taskRequest?.notes ?? extraNotes;
    const separateNotes = '\n\n' + extraNotes;
    const notes = !initial && extraNotes && taskNotes.endsWith(separateNotes)
      ? taskNotes.slice(0, -separateNotes.length).trimEnd() + ' ' + extraNotes : taskNotes;
    const relText = `${input} ${body.notes || ''}`;
    const releaseScope = workScope(body);
    const scope = atRoot ? releaseScope : {};
    const scopedTask = releaseScopeTask(relText, releaseScope);
    const preliminary = prepared?.workflow.intent === 'draft-sdd' || readOnly && !explicit?.length ? null : confirmed ?? await planReleases(
      fullTaskCommand(input) ? notes : relText, ref ? notes : body.notes?.trim() || '', known ?? scopedTask, explicit,
      known?.workspaceId ?? (atRoot ? scopedTask?.workspaceId ?? (scope.workspaceIds?.length === 1 ? scope.workspaceIds[0] : null) : root.id),
      { directive: !!ref || !!body.notes?.trim() });
    const releaseRequested = preliminary?.targets || preliminary?.releaseWarning;
    const freePrompt = (relNotes) => render((readLink ? null : nativeTemplate(agentCfg.freePromptTemplate ?? launchers[agentCfg.launcher]?.defaults.freePromptTemplate)) ?? '{text}{notes}', { text: input, notes: relNotes ? ` ${relNotes}` : '' });
    const loadTaskPrompt = readLink && (manualSend || readOnly) && !body.dryRun && !releaseRequested && prepared?.workflow.intent !== 'draft-sdd'
      ? () => taskLinkPrompt(address, original) : undefined;
    if (!ref && prepared && !releaseRequested) {
      if (body.dryRun) {
        return { prompt: original, agent, taskKey: null, location };
      }
      if (atRoot && prepared.workflow.intent !== 'draft-sdd' && prepared.workflow.harness) {
        return { ...(await routing.open(root, original, { ...prepared, loadTaskPrompt, requestId: body.requestId, model: body.model, autonomy: body.autonomy, userRequest: true }, workScope(body), null, { manualSend })), task: null };
      }
      const withIssue = await attachDraftIssue(prepared, original);
      const session = await sessions.create({ ...withIssue, directSubmission, kind: 'chat', cwd: root.path, userModelOverride: body.model, autonomy: body.autonomy,
        ...(atRoot ? {} : { workspaceId: root.id }), prompt: original, taskInput: await loadTaskPrompt?.(), model: body.model, manualSend,
        ...(!atRoot && prepared.workflow.intent !== 'draft-sdd' ? { promptUserText: original } : {}),
        includeDirs: prepared.workflow.storage ? [prepared.workflow.storage] : [] });
      return { session, task: null };
    }
    if (body.dryRun) {
      // the preview: the same templates, notes and release lines as below, nothing imported or created
      const key = known?.externalId ?? known?.id ?? taskRequest?.key;
      if (ref && key) {
        const tc = config.integrations.tasks;
        const stand = known || { id: key, externalId: key, title: '', description: '', parentId: null, branch: null,
          targets: [projectSettings.baseFor(atRoot ? null : root.id)], externalUrl: tc.urlTemplate ? fillTemplate(tc.urlTemplate, { key }) : /^https?:\/\//.test(ref) ? ref : null };
        const prompt = orch.previewTaskPrompt({ ...stand, ...(preliminary?.targets ? { targets: preliminary.targets } : {}) }, { agent, cwd: root.path, notes: preliminary?.notes ?? notes });
        return { prompt, agent, taskKey: key, targets: preliminary?.targets, publishTargets: preliminary?.publishTargets,
          releaseWarning: preliminary?.releaseWarning ?? null, location: preliminary?.workspaceId ? 'repo' : location };
      }
      return { prompt: preserveOriginal && !releaseRequested ? original : freePrompt(preliminary?.notes ?? ''), agent, taskKey: null, targets: preliminary?.targets,
        publishTargets: preliminary?.publishTargets, releaseWarning: preliminary?.releaseWarning ?? null, location: preliminary?.workspaceId ? 'repo' : location };
    }
    if (!atRoot && !ref && investigationRequest(input) && body.taskId) {
      const { taskId } = workScope(body);
      const task = existingTask(taskId) || fail(404, 'Сохранённая задача не найдена');
      if (task.workspaceId && task.workspaceId !== root.id) fail(409, 'Задача относится к другому проекту');
      const session = await sessions.create({ ...launch, directSubmission, kind: 'chat', agent, cwd: root.path, workspaceId: root.id, userModelOverride: body.model });
      sessions.deliver(session.id, { from: 'user', text: original, requestText: original, executionText: `${original}\n\n${investigationTaskContext(task)}` });
      return { session, task: null };
    }
    if (!releaseRequested && atRoot && (routing.selectsContinuation(input, scope) || scope.taskId || scope.worktree)) {
      return { ...(await routing.open(root, original, { ...launch, requestId: body.requestId, userRequest: true }, scope)), task: null };
    }
    let trackerError = null;
    let task = known || null;
    if (!task && ref && config.integrations.tasks?.enabled) {
      jobStep('Ищу задачу в трекере');
      // not in the tracker / tracker down: the agent still gets the text as is (it can read the link itself)
      task = await importIssue({ config, mcp, tasks, ref: taskRequest.key ?? ref }).catch((e) => { trackerError = e.message; return null; });
    }
    // the tracker did not answer (or is off): the task already on the board by that key is this task; with the tracker on,
    // a local one keeps the key. Without a task the chat had a link for a title, no report, no notification — it got lost.
    const key = taskRequest?.key;
    if (!task && key) {
      task = db.tasks.find((t) => t.externalId === key)
        || (taskRequest ? tasks.create({ title: key, externalId: key, ...(/^https?:\/\//.test(ref) ? { externalUrl: ref } : {}) }, 'user') : null);
    }
    jobStep('Запускаю агента');
    const linked = task ?? scopedTask;
    const plan = confirmed ?? (linked && linked !== (known ?? scopedTask) ? await planReleases(fullTaskCommand(input) ? notes : relText, notes,
      linked, explicit, linked.workspaceId ?? (atRoot ? null : root.id), { directive: !!ref || !!body.notes?.trim() }) : preliminary);
    if (plan?.releaseWarning) return { ...await askRelease(root, { kind: 'handoff', text: relText, body, taskId: linked?.id }, plan, initial?.current), task: linked || null };
    if (plan?.targets) return startReleaseTask(plan, input, notes, body, { task: linked, initial });
    if (task) {
      if (initial?.cancelled()) fail(409, 'Передача задачи отменена');
      const start = async (binding) => {
        // This route derives notes from its own input. A bound start carries that
        // input verbatim, so the standard card needs only the stored task fields.
        const standardCard = binding && effectiveTaskPromptTemplate(config, agent) === DEFAULT_TASK_PROMPT;
        const boundStart = binding && { ...binding, existingClarification: !!notes || binding.hasAttachments };
        if (standardCard && !binding.hasAttachments && !binding.sourceHasAttachments) {
          boundStart.send = (session, card, recordOnly) => {
            const suffix = '\n\nСсылка: ' + ref;
            if (/^https?:/.test(ref) && card?.endsWith(suffix)) card = card.slice(0, -suffix.length);
            return binding.send(session, card ? card + originalRequestBlock(original) : card, recordOnly);
          };
        }
        const s = await orch.start(task.id, { ...launch, agent, notes: standardCard ? '' : notes, workspaceId: atRoot ? undefined : root.id,
          location: atRoot && !task.workspaceId ? 'root' : undefined,
          initial: boundStart, nativeStart: !fullTaskCommand(input) });
        if (!s.jumped) await trackerOnStart(tasks.get(task.id));
        return { session: s, task: tasks.get(task.id), ...(trackerError ? { trackerError } : {}) };
      };
      if (!initial && (notes || /^https?:/.test(ref) && (!owner || owner.archived))) {
        const result = await routing.open(root, original, { ...launch, requestId: body.requestId, userRequest: true,
          receiptId: body.requestId ?? randomUUID(), startTask: binding => start(binding) }, {}, null, { manualSend });
        return { ...result, task: tasks.get(task.id), ...(trackerError && { trackerError }), ...(result.delivery?.receipt && { receipt: result.delivery.receipt }) };
      }
      return start(initial);
    }
    const prompt = preserveOriginal || loadTaskPrompt || readOnly ? original : freePrompt(body.notes?.trim() || '');
    // the API paths it names, looked up in every repository: the agent (and the person) see where to start
    const repoHints = atRoot ? await codeHints(`${input}\n${body.notes || ''}`, db.workspaces.filter((w) => w.isGit && !w.kind)).catch(() => []) : [];
    if (atRoot && !fullTaskCommand(input)) {
      return { ...(await routing.open(root, original,
        { ...launch, agent, title: loadTaskPrompt ? undefined : titleFrom(input) || 'Задача', repoHints, prompt, loadTaskPrompt, ignoreImplicitTask: readLink, requestId: body.requestId, userRequest: true }, scope, null, { manualSend })),
        task: null, ...(trackerError ? { trackerError } : {}) };
    }
    const s = await sessions.create({
      kind: 'chat', directSubmission, agent, cwd: root.path, promptUserText: original, ...(atRoot ? {} : { workspaceId: root.id }),
      title: loadTaskPrompt ? undefined : titleFrom(input) || 'Задача', atRoot, prompt, taskInput: await loadTaskPrompt?.(), repoHints, autonomy: body.autonomy, manualSend,
      ...(body.approvalMode ? { approvalMode: body.approvalMode } : {}), ...(body.model ? { model: body.model, userModelOverride: body.model } : {}),
    });
    if (repoHints.length) sessions.note(s.id, hintsLine(repoHints));
    return { session: s, task: null, ...(trackerError ? { trackerError } : {}) };
  }
  // WorkRuns have their own replay rules. Direct chats must also remember a
  // Home submission before the first prompt can be dispatched.
  const starting = new Map();
  const digest = value => createHash('sha256').update(value).digest('hex');
  route('POST', '/api/handoff', async input => {
    const body = input.body;
    if (body.dryRun || body.requestId == null) return handoff(input);
    if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId)) fail(400, 'Некорректный идентификатор запроса');
    const key = digest(body.requestId);
    const hash = digest(JSON.stringify(Object.keys(body).sort().map(k => [k, body[k]])));
    const pending = starting.get(key);
    const accepted = db.directSubmissions?.[key];
    if ((pending || accepted) && (pending ?? accepted).hash !== hash) fail(409, 'С тем же ID уже отправлено другое поручение');
    if (pending) return pending.result;
    if (accepted) {
      const session = sessions.find(accepted.sessionId);
      if (!session) fail(409, 'Чат этой отправки удалён. Повторный запуск требует нового запроса');
      return { session, task: null };
    }
    const result = handoff({ ...input, directSubmission: { key, hash } });
    starting.set(key, { hash, result });
    try { return await result; }
    finally { starting.delete(key); }
  });
  function existingTask(key) {
    if (!key) return null;
    const local = db.tasks.find(task => task.id === key && !task.hidden);
    if (local) return local;
    const matches = db.tasks.filter(task => !task.hidden && (task.externalId === key || task.externalUrl === key));
    if (matches.length > 1) fail(409, 'Несколько карточек с этим ключом. Укажите локальный ID задачи.');
    return matches[0] ?? null;
  }
  function openTaskInput(where, text, opts, target, initialSession, delivery = {}) {
    const startOptions = pick(opts, ['agent', 'approvalMode', 'autonomy']);
    if (initialSession?.workRoute?.strategy === 'direct' && initialSession.delegatedApprovalMode) {
      startOptions.approvalMode = initialSession.delegatedApprovalMode;
    }
    const model = initialSession ? initialSession.userModelOverride : opts.model;
    if (model) startOptions.model = model;
    return routing.open(where, text, {
      ...startOptions,
      originalText: delivery.displayText ?? text,
      userRequest: true,
      receiptId: delivery.clientMessageId ?? randomUUID(),
      startTask: ({ cancelled, send, hasAttachments }) => handoff({
        body: { input: text, ...(where.kind !== 'root' ? { workspaceId: where.id } : {}), ...startOptions },
        initial: { target, current: initialSession, exactRef: /^https?:/.test(target.ref) ? target.ref : undefined, cancelled, send, sourceHasAttachments: hasAttachments, includeDirs: [...(initialSession?.includeDirs || opts.includeDirs || []),
          ...(initialSession && fs.existsSync(sessions.attachmentsDir(initialSession.id)) ? [sessions.attachmentsDir(initialSession.id)] : [])] },
      }),
    }, {}, initialSession, delivery);
  }
  const taskEntryWorkspace = (cwd, workspaceId) => routing.rootFor(cwd, workspaceId) ||
    db.workspaces.find((w) => !w.kind && (workspaceId ? w.id === workspaceId : cwd && samePath(cwd, w.path))) ||
    (!cwd && !workspaceId ? db.workspaces.find((w) => w.kind === 'root') ?? (db.workspaces.length === 1 ? db.workspaces[0] : null) : null);
  async function startTaskRoute({ params, body, confirmed }) {
    check(body, { agent: 'string?', notes: 'string?', workspaceId: 'string?', location: 'string?' });
    if (body.location && body.location !== 'root') fail(400, 'location: "root" или не указывать');
    const task = tasks.get(params.id);
    const notes = body.notes?.trim() || '';
    const where = taskEntryWorkspace(null, body.workspaceId ?? task.workspaceId);
    if (body.workspaceId && task.workspaceId && body.workspaceId !== task.workspaceId && !confirmed) {
      fail(409, 'Задача закреплена за другим проектом. Укажите проект карточки.');
    }
    const plan = confirmed ?? await planReleases(notes, notes, task, targetsOf(body.targets), body.workspaceId ?? task.workspaceId, { directive: true });
    if (plan.releaseWarning && where) {
      const { session, releaseWarning } = await askRelease(where, { kind: 'start', body, text: notes, taskId: task.id }, plan);
      return { ...session, releaseWarning };
    }
    if (plan.releaseWarning) fail(409, plan.releaseWarning);
    if (plan.targets) tasks.update(task.id, releasePatch(plan), 'harness');
    const s = await orch.start(params.id, { ...body, autonomy: undefined,
      ...(plan.targets ? { notes: targetNotes(notes, plan), workspaceId: plan.workspaceId, location: undefined } : {}) });
    if (!s.jumped) await trackerOnStart(tasks.get(params.id));
    return s;
  }
  route('POST', '/api/tasks/:id/start', startTaskRoute);
  route('GET', '/api/tasks/:id/rework-preview', async ({ params, query }) => {
    const notes = query.notes || '';
    const plan = await planReleases(notes, notes, tasks.get(params.id), null, undefined, { directive: true });
    return orch.reworkPreview(params.id, { notes: plan.notes, agent: query.agent || undefined });
  });
  async function reworkTaskRoute({ params, body, confirmed }) {
    check(body, { notes: 'string', agent: 'string?' });
    const previous = tasks.get(params.id);
    const before = previous.status;
    const notes = body.notes.trim();
    const plan = confirmed ?? await planReleases(notes, notes, previous, targetsOf(body.targets), undefined, { directive: true });
    if (plan.releaseWarning) {
      const existing = sessions.find(previous.assigneeSessionId);
      const where = taskEntryWorkspace(existing?.cwd, previous.workspaceId);
      if (!where) fail(409, plan.releaseWarning);
      const { session, releaseWarning } = await askRelease(where, { kind: 'rework', body, text: notes, taskId: previous.id }, plan);
      return { ...session, releaseWarning };
    }
    if (plan.targets) tasks.update(previous.id, releasePatch(plan), 'harness');
    const s = await orch.rework(params.id, plan.targets ? { ...body, notes: targetNotes(notes, plan) } : body);
    const task = tasks.get(params.id);
    tracker.syncMove(task, before, 'in_progress');

    return s;
  }
  route('POST', '/api/tasks/:id/rework', reworkTaskRoute);
  route('POST', '/api/tasks/:id/review', ({ params }) => orch.review(params.id));
  route('POST', '/api/tasks/:id/target-checks', ({ params }) => orch.delivery.retry(tasks.get(params.id)));
  route('POST', '/api/tasks/:id/port', ({ params, body }) => {
    check(body, { target: 'string', agent: 'string?', workspaceId: 'string?' });
    if (body.source !== undefined) check(body.source, { anchor: 'string', head: 'string', commits: 'array?', branch: 'string?' });
    return orch.port(params.id, body.target, { agent: body.agent, workspaceId: body.workspaceId, source: body.source });
  });
  const issueLookups = new Map();
  function issueSnapshot(key) {
    if (!issueLookups.has(key)) {
      const lookup = readIssueSnapshot({ config, mcp, ref: key }).catch(() => ({
        key, status: 'unavailable', reason: 'OneWork не подтвердил данные задачи. Не заменяйте их предположениями.',
      })).finally(() => issueLookups.delete(key));
      issueLookups.set(key, lookup);
    }
    return issueLookups.get(key);
  }
  async function taskLinkPrompt(text, original = text) {
    const tracker = config.integrations.tasks;
    const key = tracker?.enabled && taskContextKey(text, tracker.urlTemplate);
    if (!key) return;
    const issue = await issueSnapshot(key);
    if (issue.status !== 'read') return;
    const repos = db.workspaces.filter(w => w.isGit && !w.kind);
    const shown = new Set(urlsIn(issue.description + '\n' + original));
    const links = issue.externalLinks.map(({ name, url }) => {
      const source = issue.documentSources.find(s => s.path === url);
      const local = localCopyOf(url, repos);
      const label = source ? 'обязательный источник ' + (source.kind === 'sa' ? 'СА' : 'SDD') : '';
      const copy = local && 'возможная локальная копия ' + local + ', сверь ревизию';
      const detail = [shown.has(url) ? '' : url, label, copy].filter(Boolean).join(' — ');
      return detail && name + ': ' + detail;
    });
    const guidance = taskLinkReadOnly(text, tracker.urlTemplate, true)
      ? '[harness] Данные карточки для проверки. Ответ дай в чате без изменения файлов.'
      : '[harness] Данные карточки для справки. Следуй поручению пользователя. Если результат не указан, учти индивидуальную зону работы. Если цель всё ещё неясна, уточни её до изменений.';
    const related = issue.related?.filter(item => item.kind).map(item =>
      [item.key, item.title, item.description, item.status === 'unavailable' && 'Источник недоступен.'].filter(Boolean).join(' — '));
    const executionText = [guidance,
      key + ': ' + issue.title, issue.description, ...links, ...(related ?? [])].filter(Boolean).join('\n') + originalRequestBlock(original);
    const ref = fillTemplate(tracker.urlTemplate, { key });
    const direct = !!exactTaskIntent(text, tracker.urlTemplate, existingTask, false, true);
    const link = leadingTaskLink(text, tracker.urlTemplate);
    const sourceLink = link && !link.tail.trim() && issue.documentSources?.some(entry => entry.required !== false);
    return { executionText, snapshot: { ...issue, ref }, prepare: direct || sourceLink };
  }
  async function attachDraftIssue(prepared, text) {
    if (prepared.workflow.intent !== 'draft-sdd') return prepared;
    const template = config.integrations?.tasks?.urlTemplate;
    const keys = new Map();
    for (const [url] of text.matchAll(/https?:\/\/[^\s<>()"\x60]+/gi)) {
      const ref = url.replace(/[.,;:!?»\]]+$/, '');
      const key = configuredTaskKey(ref, template);
      if (key) keys.set(key, fillTemplate(template, { key }));
    }
    if (!keys.size) return prepared;
    if (keys.size > 1) fail(409, 'Для SDD укажите одну задачу OneWork');
    const [[key, ref]] = keys;
    return { ...prepared, workflow: { ...prepared.workflow, taskSnapshot: { ...await issueSnapshot(key), ref } } };
  }
  const releaseAnswers = new Map();
  function answerRelease(session, { questionId, expectedTurn, answer, skip }) {
    const pending = session.releaseIntake;
    if (!pending || questionId && pending.questionId !== questionId) return null;
    if (expectedTurn != null && pending.turn !== expectedTurn) fail(409, 'Вопрос относится к другому ходу');
    if (releaseAnswers.has(session.id)) fail(409, 'Ответ о ветках уже обрабатывается');
    if (skip) {
      sessions.expireQuestion(session.id, pending.questionId, 'skipped');
      sessions.update(session.id, { releaseIntake: null });
      store.flush();
      return { answered: true, questionId: pending.questionId };
    }
    const text = answer?.trim();
    if (!text || text.length > 8000) fail(400, 'Укажите точные имена репозитория и веток');
    const result = (async () => {
      const where = getWs(pending.whereId);
      const task = pending.taskId ? tasks.get(pending.taskId) : null;
      const choice = pending.choices.find((item) => item.label === text);
      const typed = choice ? null : text.match(/^([^:·]+)\s*[:·]\s*(.+)$/u);
      const repo = typed?.[1].trim();
      const selectedRepos = repo ? gitRepos(where).filter((ws) => ws.id === repo || ws.name === repo) : [];
      if (repo && selectedRepos.length !== 1) fail(422, 'Укажите точное имя или ID одного репозитория');
      const selected = choice?.workspaceId ?? selectedRepos[0]?.id ?? task?.workspaceId ?? where.id;
      const targets = choice?.targets ?? (typed?.[2] ?? text).split(/\s*(?:→|,|\s)\s*/u)
        .filter(Boolean).map((branch) => branch.replace(/^[`"«]|[`"»]$/gu, ''));
      const request = targetRequest(pending.text, { explicit: targetsOf(pending.body.targets), directive: true });
      if (request?.transfer && new Set(targets).size < 2) fail(422, 'Укажите основную ветку и каждую ветку переноса');
      const plan = await planReleases('', '', task, targetsOf(targets), selected);
      if (!plan.targets) fail(422, plan.releaseWarning);
      const publication = await resolveTargetPlan(targetRequest(pending.text, { explicit: targets }), getWs(plan.workspaceId), {
        base: plan.base, priorPrs: task?.publishTargets, priorExclusions: task?.publishExclusions,
      });
      plan.publishTargets = choice?.publishTargets ?? publication.publishTargets;
      plan.publishExclusions = publication.publishExclusions;
      plan.operation = request?.operation;
      plan.updateTargets = publication.updateTargets;
      let next;
      if (pending.kind === 'start' || pending.kind === 'rework') {
        next = await (pending.kind === 'start' ? startTaskRoute : reworkTaskRoute)({ params: { id: task.id }, body: pending.body, confirmed: plan });
      } else if (pending.kind === 'handoff') {
        next = (await handoff({ body: pending.body, confirmed: plan })).session;
      } else if (session.taskId && session.taskId === task?.id) {
        tasks.update(task.id, releasePatch(plan), 'harness');
        next = session;
      } else {
        next = (await startReleaseTask(plan, pending.text, '', pending.body, { task })).session;
      }
      sessions.completeRouteQuestion(session.id, pending.questionId, text);
      sessions.update(session.id, { releaseIntake: null, ...(next.id === session.id ? {} : { continuedTo: next.id }) });
      store.flush();
      if (next === session) sessions.deliver(session.id, { from: 'user', text: pending.text, requestText: pending.text, executionText: targetNotes(pending.text, plan) });
      return { answered: true, questionId: pending.questionId, sessionId: next.id };
    })().finally(() => releaseAnswers.delete(session.id));
    releaseAnswers.set(session.id, result);
    return result;
  }

  return {
    existingTask, taskEntryWorkspace, workScope, openTaskInput, taskLinkPrompt, attachDraftIssue, answerRelease,
    planReleases, releaseScopeTask, openReleaseInput, answerReleaseProposal, proposeReleaseTargets, inspectTargets,
  };
}
