import { createHash } from 'node:crypto';
import { homeFiles } from './chat-inputs.js';
import { redactHistory } from './acp-recovery.js';
import { gigaHookActivity } from './launchers.js';
import { attachmentBlock, clipboardFile, clipboardLabelText, expandClipboard, outsideClipboard } from './clipboard-attachments.js';
import { peerMessageId, previewCompletedTool, transcriptContext, transcriptPage, transcriptRefs, transcriptSearch, transcriptSkillActivity } from './transcript-view.js';
import { createTurnEditPager, transcriptTurnEditPreview, turnEditDiffReader } from './turn-edits.js';
import { checkLaunchAutonomy, settledTool } from './sessions.js';
import { prepareTextWorkflow } from './workflow-intent.js';
import { bindingTaskKey, exactTaskIntent, hasTaskLink, taskLinkReadOnly } from './task-intent.js';
import { fullTaskCommand } from './work-routing.js';
import { targetRequest, releaseContextReply } from './releases.js';
import { importIssue } from './integrations/tasks.js';
import { turnPulls } from './integrations/pr.js';
import { check, fail, pick, notGarbled, requireWindowSnapshot } from './route-validation.js';
import { autonomyDirective } from './workspace-operations.js';
import { ordinaryChat } from './related-chats.js';
import { safeToolText } from './chat-diff.js';

const CLI_LIVE_TEXT = 'Владение внешней сессией CLI не подтверждено. Завершите работу в исходном терминале или создайте независимое ответвление.';

const compactQuote = text => text.trim().replace(/\s+/gu, ' ');

function messageReply(source, selected) {
  const raw = redactHistory(source.displayText || source.text);
  const block = selected != null && source.kind === 'user' && attachmentBlock.exec(raw);
  const original = block ? raw.slice(0, block.index) : raw;
  const text = compactQuote(original);
  const ref = { id: source.id, author: source.kind, turn: source.turn };
  if (selected == null) return { ...ref, text: text.length > 960 ? text.slice(0, 960) + '…' : text };
  const excerpt = compactQuote(redactHistory(selected));
  if (!text.includes(excerpt)) {
    // The browser selects rendered prose, without Markdown markers or link destinations.
    const files = block && block[1].trim().split('\n');
    const visible = files ? original.replace(/\[(Файл|Изображение) №([1-9]\d*)\]/gu, (tag, kind, n) => {
      const file = files[Number(n) - 1];
      return file && /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file) === (kind === 'Изображение') ? ' ' : tag;
    }) : original;
    const prose = visible.replace(/^ {0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
      .replace(/!?\[([^\[\]\n]+)\]\([^\n)]*\)/g, '$1')
      .replace(/(\*\*?|__|~~|`)([^\n]+?)\1/g, '$2')
      .replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, '$1');
    if (!compactQuote(redactHistory(prose)).includes(excerpt)) fail(409, 'Фрагмент не найден в сообщении. Выделите текст ещё раз.');
  }
  return { ...ref, text: excerpt, excerpt: true };
}

// Порядковый номер остаётся тем же и в отфильтрованном списке. Тексты ответов не читаем.
function userNavigation(list, query) {
  const requested = Number(query.offset);
  const offset = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  const limit = query.limit === '0' ? 0 : 100;
  const needle = String(query.q ?? '').trim().slice(0, 256).toLowerCase();
  const items = [];
  let count = 0;
  let total = 0;
  let before = 0;
  for (const m of list) {
    if (m.id === query.anchor) before = count;
    if (m.kind !== 'user' || (m.from && m.from !== 'user')) continue;
    count++;
    if (needle && !m.displayText?.toLowerCase().includes(needle) && !m.text?.toLowerCase().includes(needle)) continue;
    if (total++ < offset || items.length >= limit) continue;
    const text = m.displayText ?? m.text ?? '';
    const label = clipboardLabelText(text.slice(0, 512)).replace(/\s+/gu, ' ').trim().slice(0, 160);
    items.push({ id: m.id, n: count, at: m.at, text: label || 'Вложения' });
  }
  return { count, before, total, offset, items };
}

// Match only the displayed conversation. Never search a hidden prompt to produce a visible snippet.
function projectMessages(chats, needle, lookupMessages) {
  const budget = { remaining: 24 * 1024 * 1024 };
  const items = [];
  let partial = chats.length > 16;
  let chars = 2_000_000;
  for (const chat of chats.slice(0, 16)) {
    let rows;
    try { rows = lookupMessages(chat.id, budget); } catch { rows = null; }
    if (!rows) { partial = true; continue; }
    if (rows.length > 1000) partial = true;
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 1000); i--) {
      const m = rows[i];
      if (m.sessionId !== chat.id || m.hidden || m.imported || m.provenance || m.agentMessage || m.peerReply || m.answerTo ||
          m.tool || m.permission || m.question || m.command || m.link || m.deliveryState === 'cancelled' ||
          (chat.status === 'running' && m.turn === chat.turnCount)) continue;
      if (!(m.kind === 'user' && m.from === 'user' || m.kind === 'assistant' && m.from == null)) continue;
      const raw = m.displayText ?? m.text;
      if (typeof raw !== 'string' || raw.length > 64000) { partial = true; continue; }
      chars -= raw.length;
      if (chars < 0) return { items, partial: true };
      const text = safeToolText(outsideClipboard(raw.replace(/\r\n/g, '\n').replace(attachmentBlock, '')))
        .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|~{3}[\s\S]*?(?:~{3}|$)/g, ' ')
        .replace(/<!--[\s\S]*?(?:-->|$)|\]\([^)\n]*\)/g, ' ')
        .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|sk-(?:live-|proj-)?)[\w-]{12,}|\bAKIA[A-Z\d]{16}\b/gi, '[скрыто]')
        .replace(/[A-Za-z0-9+/_-]{80,}={0,2}/g, '[данные]')
        .replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
      const at = text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      const start = Math.max(0, at - 32);
      const end = at + needle.length + 64;
      items.push({ sessionId: chat.id, messageId: m.id,
        text: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '') });
      if (items.length >= 30) return { items, partial: true };
    }
  }
  return { items, partial };
}

export function registerSessionRoutes({ route, config, db, lookupMessages, sessions, tasks, routing, orch, mcp, bus, streams, rememberFolder, intake }) {
  const {
    existingTask, taskEntryWorkspace, workScope, openTaskInput, taskLinkPrompt, attachDraftIssue, answerRelease,
    planReleases, releaseScopeTask, openReleaseInput, answerReleaseProposal,
  } = intake;

  // The picker alone must not create a chat. Prepare a single empty session
  // at Send, then use its normal message route, including the clipboard lease.
  const preparing = new Map();
  route('POST', '/api/home-drafts/:id/prepare', async ({ params, body }) => {
    const { requestId, paths } = check(body, { requestId: 'string', paths: 'array' });
    if (!/^[\w-]{8,100}$/.test(requestId)) fail(400, 'Неизвестный запрос');
    const dir = sessions.homeDraftDir(params.id);
    const opts = pick(body, ['agent', 'workspaceId', 'cwd', 'model', 'autonomy', 'approvalMode']);
    checkLaunchAutonomy(opts.autonomy, 'chat');
    const digest = value => createHash('sha256').update(value).digest('hex');
    const key = digest('home-draft/' + requestId);
    const hash = digest(JSON.stringify([params.id, opts, paths]));
    const previous = preparing.get(key) ?? db.directSubmissions?.[key];
    if (previous && previous.hash !== hash) fail(409, 'С тем же ID уже подготовлен другой запрос');
    if (previous?.result) return previous.result;
    const copy = homeFiles(dir, paths);
    const prepare = async () => {
      const session = previous ? sessions.get(previous.sessionId) : await sessions.create({
        ...opts, kind: 'chat', deferSetup: true, userModelOverride: opts.model, directSubmission: { key, hash },
      });
      return { sessionId: session.id, session: sessions.view(session), paths: copy(sessions.attachmentsDir(session.id)) };
    };
    const result = prepare();
    preparing.set(key, { hash, result });
    try { return await result; }
    finally { preparing.delete(key); }
  });

  const taskTarget = text => exactTaskIntent(text, config.integrations.tasks?.urlTemplate, existingTask,
    false, config.integrations.tasks?.enabled === true);
  const questionAboutTask = text => taskLinkReadOnly(text, config.integrations.tasks?.urlTemplate, config.integrations.tasks?.enabled === true);
  // sessions
  route('POST', '/api/workspaces/:id/message-search', ({ params, body }) => {
    const { q, sessionIds } = check(body ?? {}, { q: 'string', sessionIds: 'array' });
    const needle = compactQuote(q).toLowerCase();
    if (needle.length < 3 || q.length > 180 || sessionIds.length > 256) fail(400, 'Укажите от 3 до 180 символов и до 256 чатов');
    if (!db.workspaces.some(w => w.id === params.id)) fail(404, 'Проект не найден');
    const visible = new Set(sessionIds);
    const chats = db.sessions.filter(s => visible.has(s.id) && s.workspaceId === params.id &&
        !s.sidebarHidden && ordinaryChat(s) && sessions.chatTrusted(s))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return projectMessages(chats, needle, lookupMessages);
  });
  route('POST', '/api/sessions', async ({ body }) => {
    notGarbled(body?.title, body?.prompt);
    const opts = pick(body, ['kind', 'agent', 'cwd', 'workspaceId', 'title', 'prompt', 'role', 'approvalMode', 'autonomy', 'model', 'command', 'includeDirs', 'shellProfile']);
    const { manualSend } = check(body, { manualSend: 'boolean?' });
    checkLaunchAutonomy(opts.autonomy, opts.kind);
    if (opts.shellProfile !== undefined && (opts.kind !== 'terminal' || (opts.agent !== undefined && opts.agent !== 'shell'))) {
      fail(400, 'shellProfile доступен только для терминала с agent: shell');
    }
    if (opts.model) opts.userModelOverride = opts.model;
    if ((opts.kind === 'chat' || !opts.kind) && typeof opts.prompt === 'string') {
      const where = taskEntryWorkspace(opts.cwd, opts.workspaceId);
      const root = where?.kind === 'root' ? where : null;
      const address = outsideClipboard(opts.prompt).replace(attachmentBlock, '');
      const flow = prepareTextWorkflow({ config, opts, text: opts.prompt, cwd: opts.cwd ?? where?.path, root, workspaces: db.workspaces });
      const prepared = flow?.workflow.intent === 'draft-sdd' || !questionAboutTask(address) ? flow : null;
      const scope = workScope(body);
      const mayLink = prepared?.workflow.intent !== 'draft-sdd' && where && !Object.keys(scope).length;
      const ref = mayLink && taskTarget(address);
      if (ref) {
        const { session, delivery } = await openTaskInput(where, opts.prompt, opts, ref, null, { manualSend });
        return { ...session, ...(delivery?.receipt && { receipt: delivery.receipt }) };
      }
      if (where && prepared?.workflow.intent !== 'draft-sdd' && targetRequest(opts.prompt)) {
        const task = releaseScopeTask(opts.prompt, scope);
        const plan = await planReleases(opts.prompt, '', task, null, where.kind ? task?.workspaceId : where.id);
        if (plan.targets || plan.releaseWarning) return (await openReleaseInput(where, opts.prompt, opts, plan, null, scope)).session;
      }
      if (mayLink && hasTaskLink(address, config.integrations.tasks?.urlTemplate)) {
        opts.taskInput = await taskLinkPrompt(address, opts.prompt);
      }
      if (root && prepared?.workflow.intent !== 'draft-sdd' && prepared?.workflow.harness) return (await routing.open(root, opts.prompt,
        { ...prepared, ...pick(opts, ['model', 'title', 'includeDirs', 'autonomy', 'taskInput']), userRequest: true }, workScope(body), null, { manualSend })).session;
      if (prepared) return sessions.create({
        ...opts, ...await attachDraftIssue(prepared, opts.prompt), kind: 'chat', cwd: opts.cwd ?? where?.path, manualSend,
        ...(prepared.workflow.intent !== 'draft-sdd' ? { promptUserText: opts.prompt } : {}),
        includeDirs: [...(opts.includeDirs || []), ...(prepared.workflow.storage ? [prepared.workflow.storage] : [])],
      });
    }
    if ((opts.kind === 'chat' || !opts.kind) && typeof opts.prompt === 'string' && opts.prompt.trim() && !fullTaskCommand(opts.prompt)) {
      const root = routing.rootFor(opts.cwd, opts.workspaceId);
      if (root) {
        const scope = workScope(body);
        const ignoreImplicitTask = !routing.selectsContinuation(opts.prompt, scope) && hasTaskLink(opts.prompt, config.integrations.tasks?.urlTemplate);
        return (await routing.open(root, opts.prompt, { ...pick(opts, ['agent', 'model', 'title', 'approvalMode', 'autonomy', 'includeDirs', 'taskInput']), ignoreImplicitTask, userRequest: true }, scope, null, { manualSend })).session;
      }
    }
    const s = await sessions.create({ ...opts, deferSetup: true, manualSend,
      ...(opts.prompt && (opts.kind === 'chat' || !opts.kind) ? { promptUserText: opts.prompt } : {}) });
    if (typeof body.cwd === 'string') rememberFolder(s.cwd);
    return s;
  });
  // Built-in transcripts follow their parent when archived or removed. A stale
  // client must not rename, detach or delete one independently.
  function independentSession(id) {
    const session = sessions.get(id);
    if (session.virtual) fail(409, 'Встроенный субагент доступен только для чтения. Управляйте родительским чатом.');
    return session;
  }
  route('PATCH', '/api/sessions/:id', ({ params, body }) => {
    independentSession(params.id);
    return sessions.view(sessions.patch(params.id, body));
  });
  route('POST', '/api/sessions/:id/chat-management', ({ params, body }) =>
    orch.decideChatManagement(sessions.get(params.id), check(body, { proposalId: 'string', decision: 'string', sessionIds: 'array?' })));
  route('PUT', '/api/sessions/:id/output-folder', ({ params, body }) =>
    orch.decideOutputFolder(sessions.get(params.id), check(body, { decision: 'string', path: 'string?', proposalId: 'string?', expectedId: 'string?' })));
  route('GET', '/api/sessions/:id/plan-actions', ({ params }) => orch.planActions.projection(sessions.get(params.id)));
  route('POST', '/api/sessions/:id/plan-actions', ({ params, body }) =>
    orch.planActions.decide(sessions.get(params.id), check(body, {
      action: 'string', planId: 'string', revision: 'number', turn: 'number', nodeIds: 'array?',
    })));
  route('GET', '/api/sessions/:id/deletion-preview', ({ params }) => sessions.deletionPreview(params.id));
  route('POST', '/api/sessions/:id/delete-team', ({ params, body, req }) => {
    independentSession(params.id);
    if (sessions.cliLive(params.id)) fail(409, CLI_LIVE_TEXT);
    const { children, force, keep, confirmation } = check(body ?? {}, { force: 'boolean?', keep: 'array?', confirmation: 'string?' });
    if (!Array.isArray(children) || children.some(row => typeof row?.id !== 'string' ||
        !Number.isSafeInteger(row.turnCount) || row.turnCount < 0)) fail(400, 'Нужны идентификаторы чатов и номера ходов.');
    requireWindowSnapshot(req, confirmation);
    return sessions.remove(params.id, { children, force, keep, confirmation, withTeam: true });
  });
  route('DELETE', '/api/sessions/:id', ({ params, query, req }) => {
    if (sessions.cliLive(params.id)) fail(409, CLI_LIVE_TEXT);
    if (independentSession(params.id).kind === 'chat') requireWindowSnapshot(req, query.confirmation);
    sessions.remove(params.id, { force: query.force === '1', confirmation: query.confirmation, withTeam: true });
  });
  // the transcript keeps every tool output whole; the list sends at most 64 KB of each (full text on demand)
  const OUTPUT_MAX = 64 * 1024;
  route('GET', '/api/sessions/:id/workflow', ({ params }) =>
    orch.nativeWorkflowDetail(params.id) ?? fail(404, 'Нет нативного workflow'));
  route('POST', '/api/sessions/:id/workflow/retry', ({ params, body, req }) => {
    if (req.harnessActor || req.headers['x-harness-session'] !== undefined ||
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      fail(403, 'Повтор проверки может запросить только локальный пользователь.');
    }
    if (decodeURIComponent(req.url.split('/')[3]) !== params.id) fail(409, 'Чат изменился. Откройте текущую проверку.');
    const { attemptId, clientMessageId } = check(body ?? {}, { attemptId: 'string', clientMessageId: 'string' });
    if (Object.keys(body).length !== 2 || !attemptId.trim()) fail(400, 'Передайте только attemptId и clientMessageId');
    if (routing.readMessage(params.id, clientMessageId)) fail(409, 'ID уже принадлежит другой доставке');
    return orch.retryNativeVerification(params.id, attemptId, clientMessageId);
  });
  route('GET', '/api/sessions/:id/skill-activity', ({ params, query }) =>
    transcriptSkillActivity(sessions.messages(params.id), query.limit));
  route('GET', '/api/sessions/:id/hook-activity', ({ params }) => {
    const session = sessions.get(params.id);
    return gigaHookActivity(session, config.agents[session.agent]);
  });
  const turnEditPage = createTurnEditPager();
  route('GET', '/api/sessions/:id/turn-edits', async ({ params, query }) => {
    const session = sessions.get(params.id);
    const reader = await turnEditDiffReader();
    if (query.message !== undefined) {
      const list = sessions.messages(params.id);
      const m = list[sessions.messageIndex(params.id, query.message)] ?? fail(404, 'Сообщение не найдено');
      return { lines: transcriptTurnEditPreview(m, query.file, session.cwd, reader) };
    }
    const runningTurn = session.status === 'running' && !session.turnClosing ? session.turnCount : null;
    const live = runningTurn != null && Number(query.live) === runningTurn &&
      Number(query.from) === runningTurn && Number(query.to) === runningTurn;
    return turnEditPage(params.id, query, () => sessions.messages(params.id), session.cwd, reader, live ? null : runningTurn)
      ?? fail(400, 'Некорректный диапазон ходов');
  });
  route('GET', '/api/sessions/:id/peer-message', ({ params, query }) => {
    const messageId = sessions.find(params.id) && sessions.find(query.peer) &&
      peerMessageId(id => sessions.messages(id), params.id, query.peer, query.receipt);
    if (!messageId) fail(404, 'Связанное сообщение не найдено.');
    return { messageId };
  });
  route('GET', '/api/sessions/:id/messages', ({ params, query }) => {
    const list = sessions.messages(params.id);
    if (query.view === 'user-nav') return userNavigation(list, query);
    const s = sessions.find(params.id);
    const live = !!s && sessions.isRunning(s.virtual ? s.parentId : s.id); // a sub-agent lives while its parent runs
    if (query.view === 'search') return transcriptSearch(list, String(query.q ?? '').slice(0, 512),
      query.offset === undefined ? undefined : Number(query.offset));
    if (query.view === 'context') return { items: transcriptContext(list) };
    const page = query.view === 'page';
    const window = page ? transcriptPage(list, query, (id) => sessions.messageIndex(params.id, id)) : null;
    if (page && !window) fail(404, 'Сообщение для перехода не найдено.');
    if (query.stream) streams.watch(query.stream, params.id);
    const present = (m) => {
      if (m.kind !== 'tool' || !m.tool) return m;
      // a call left «running» by a turn that is over (a restart, a lost result) shows as ended, not spinning forever
      let tool = m.tool.status === 'running' && !live ? settledTool(m.tool) : m.tool;
      if (tool.bgShell) {
        const canStop = tool.bgShell.canStop === true && tool.bgShell.state === 'running' &&
          !s?.archived && s?.bgShells?.includes(m.id) === true;
        if (tool.bgShell.canStop !== canStop) tool = { ...tool, bgShell: { ...tool.bgShell, canStop } };
      }
      if (page && query.preview === '1') tool = previewCompletedTool(tool);
      if (typeof tool.output === 'string' && tool.output.length > OUTPUT_MAX) tool = { ...tool, output: tool.output.slice(0, OUTPUT_MAX), outputTruncated: true };
      return tool === m.tool ? m : { ...m, tool };
    };
    const items = (window?.items ?? list).map(present);
    if (window) {
      const refs = query.before === undefined && query.after === undefined && query.around === undefined
        ? transcriptRefs(list, s) : { first: null, refs: [] };
      return { ...window, items, cursor: bus.cursor, first: refs.first, refs: refs.refs.map(present) };
    }
    return query.withCursor === '1' ? { items, cursor: bus.cursor } : items;
  });
  route('GET', '/api/sessions/:id/messages/:mid/output', ({ params }) => {
    const m = sessions.messages(params.id)[sessions.messageIndex(params.id, params.mid)] || fail(404, `сообщение ${params.mid} не найдено`);
    return { output: m.tool?.output ?? null };
  });
  route('GET', '/api/sessions/:id/messages/:mid/input', ({ params }) => {
    const m = sessions.messages(params.id)[sessions.messageIndex(params.id, params.mid)] || fail(404, 'Сообщение не найдено');
    return { input: m.tool?.input ?? null };
  });
  let pendingMessageRoutes = 0;
  // Keep the guarded admission synchronous. Older runtimes have no such route.
  route('POST', '/api/sessions/:id/messages/recover', ({ params, body, req }) => {
    const { text, clientMessageId } = check(body, { text: 'string', clientMessageId: 'string' });
    const session = sessions.get(params.id);
    const prior = routing.readMessage(session.id, clientMessageId) ?? sessions.readDelivery(session.id, clientMessageId);
    if (prior) return prior;
    const version = req.headers['x-steer-admission-version'];
    if (pendingMessageRoutes || !version || version !== sessions.steerAdmissionVersion(session) ||
        body.deliveryMode !== 'steer' || body.manualSend !== true || body.cut || body.force ||
        body.intent != null || body.replyTo != null || body.replyQuote != null || Object.keys(workScope(body)).length ||
        !text.trim() || text.trimStart().startsWith('/') || outsideClipboard(text) !== text || attachmentBlock.test(text) ||
        autonomyDirective(text) || targetRequest(text) || releaseContextReply(text) ||
        taskTarget(text) || questionAboutTask(text) ||
        (routing.rootFor(session.cwd, session.workspaceId) && routing.selectsContinuation(text))) {
      fail(409, 'Автоматический повтор недоступен. Проверьте приём сообщения.');
    }
    notGarbled(text);
    return sessions.deliver(session.id, { from: 'user', sourceId: session.id, text, requestText: text,
      clientMessageId, deliveryMode: 'steer', manualSend: true, humanSteer: true });
  });
  // `cut: true` is an explicit interruption. An ordinary correction can use an observed Harness tool response.
  async function submitMessage({ params, body }) {
    const { text: wireText, cut, force, clientMessageId, deliveryMode, intent, replyTo, replyQuote, manualSend } = check(body, {
      manualSend: 'boolean?',
      text: 'string', cut: 'boolean?', force: 'boolean?', clientMessageId: 'string?', deliveryMode: 'string?', intent: 'string?', replyTo: 'string?', replyQuote: 'string?',
    });
    const session = sessions.get(params.id);
    const restricted = sessions.userInputRestriction(session);
    if (restricted) fail(409, restricted);
    if (intent != null && (!session.plan || !['info', 'clarification', 'conversation'].includes(intent))) fail(400, 'Укажите вид сообщения узлу плана');
    const { text, displayText } = expandClipboard(wireText, session.id, sessions.attachmentsDir(session.id));
    if (displayText && !clientMessageId) fail(400, 'Для вставленного текста нужен clientMessageId');
    notGarbled(wireText);
    if (!text.trim()) fail(400, 'нужен текст сообщения');
    const root = !session.parentId && session.kind === 'chat' && routing.rootFor(session.cwd, session.workspaceId);
    const scope = workScope(body);
    const delivery = { sourceId: session.id, clientMessageId, requestText: displayText ?? text, displayText, deliveryMode, manualSend, cut: cut === true, force: force === true };
    if (replyQuote != null && (!replyTo || !replyQuote.trim() || replyQuote.length > 960)) {
      fail(400, 'Выберите фрагмент сообщения длиной от 1 до 960 символов');
    }
    if (replyTo != null) {
      if (!replyTo || session.kind !== 'chat' || Object.keys(scope).length || text.trimStart().startsWith('/')) {
        fail(400, 'Ответ на сообщение доступен для обычного текста в этом чате');
      }
      const source = sessions.messages(session.id)[sessions.messageIndex(session.id, replyTo)];
      if (!source?.text?.trim() || !(source.kind === 'assistant' ||
          source.kind === 'user' && (!source.from || source.from === 'user') && !source.options?.length)) {
        fail(409, 'Исходное сообщение не найдено в этом чате.');
      }
      delivery.reply = messageReply(source, replyQuote);
    }
    const deliverHere = () => session.plan
      ? orch.userPlanMessage(session, { ...delivery, text, intent })
      : sessions.deliver(params.id, { ...delivery, from: 'user', text, humanSteer: true });
    if (clientMessageId != null) {
      const prior = routing.replayMessage(text, scope, delivery);
      if (prior) return prior;
      const local = sessions.readDelivery(session.id, clientMessageId);
      if (local?.receipt.state === 'cancelled' && !session.plan) return local;
      if (local) {
        if (Object.keys(scope).length) fail(409, 'Сообщение уже принято без этого маршрута');
        return deliverHere();
      }
    }
    if (sessions.cliLive(params.id)) {
      if (force === true || cut === true || Object.keys(scope).length) fail(409, CLI_LIVE_TEXT);
      return deliverHere();
    }
    if (session.plan || session.parentId) {
      if (Object.keys(scope).length) fail(409, 'Сообщение исполнителю отправляется в текущий чат');
      return deliverHere();
    }
    if (delivery.reply) return deliverHere();
    if (session.workflow?.intent === 'draft-sdd') {
      if (Object.keys(scope).length) fail(409, 'Сообщение для SDD отправляется в текущий чат');
      return deliverHere();
    }
    // A composer send is addressed to the open chat. Text, including a task or
    // branch name, is not a request to transfer ownership. Explicit handoffs
    // and answers to routing cards have separate, scoped entry points.
    const sharedBranch = !session.turnCount && session.branchedFrom && session.continuation?.shared;
    if (sharedBranch && (!root || root.id !== sharedBranch.rootId || Object.keys(scope).length)) {
      fail(409, 'Область продолжения изменилась. Сверьте общую папку и выбранные проекты.');
    }
    const here = !!sharedBranch || manualSend === true && !Object.keys(scope).length;
    if (session.releaseIntake && !cut && !force) {
      if (here) fail(409, 'Ответьте на вопрос о ветках в карточке или пропустите его.');
      return answerRelease(session, { answer: displayText ?? text });
    }
    const freeChat = !session.workflow && !session.parentId && !session.taskId && session.kind === 'chat' && !session.queue?.length;
    const first = freeChat && !session.turnCount;
    const idleConversation = freeChat && ['idle', 'done'].includes(session.status) &&
      !sessions.isRunning(session.id) && !sessions.executionQueued(session.id) && !session.turnClosing &&
      !session.stopping && !session.continuedTo && !session.waitingFor && !session.openQuestionCount && !session.pendingQuestion &&
      !session.interrupted && !session.acpRecovery && !session.startBlocked && !session.orchestrationPlan &&
      (!session.workRoute || session.workRoute.strategy === 'direct' || !session.routingId && session.workRoute.executionMode === 'solo');
    const where = (first || idleConversation) && taskEntryWorkspace(session.cwd, session.workspaceId);
    const address = first || idleConversation ? outsideClipboard(displayText ?? text).replace(attachmentBlock, '') : '';
    const flow = first ? prepareTextWorkflow({ config, opts: session, text, cwd: session.cwd, root, workspaces: db.workspaces }) : null;
    const prepared = flow?.workflow.intent === 'draft-sdd' || !questionAboutTask(address) ? flow : null;
    if (prepared?.workflow.intent === 'draft-sdd') {
      const withIssue = await attachDraftIssue(prepared, text);
      if (clientMessageId != null) {
        const prior = sessions.readDelivery(session.id, clientMessageId);
        if (prior?.receipt.state === 'cancelled') return prior;
      }
      if (!session.workflow) sessions.update(session.id, { workflow: withIssue.workflow, approvalMode: prepared.approvalMode ?? session.approvalMode,
        readOnly: true, ...(prepared.workflow.storage ? { includeDirs: [...(session.includeDirs || []), prepared.workflow.storage] } : {}) });
      return sessions.deliver(params.id, { from: 'user', text, displayText, clientMessageId, deliveryMode, manualSend });
    }
    if (!here && !cut && !force && !fullTaskCommand(text)) {
      const selected = routing.choose(session, { answer: text }, scope, delivery);
      if (selected) return selected;
    }
    if (!sharedBranch && where && idleConversation && !cut && !force && !Object.keys(scope).length) {
      const ref = taskTarget(address);
      if (!here && ref) {
        const result = await openTaskInput(where, text, session, ref, session, delivery);
        return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
          : { ...result.delivery, ...(!result.delivery && result.session.jumped && { jumped: true }), sessionId: result.session.id, routing: result.routing };
      }
      // Reading a card in the composer must not start a different task chat or
      // claim a branch. Keep the receipt and visible message in the current chat.
      if (first && (ref || hasTaskLink(address, config.integrations.tasks?.urlTemplate))) {
        const prompt = await taskLinkPrompt(address, text);
        if (clientMessageId != null) {
          const prior = routing.replayMessage(text, scope, delivery);
          if (prior) return prior;
          const local = sessions.readDelivery(session.id, clientMessageId);
          if (local) return local.receipt.state === 'cancelled' ? local : deliverHere();
        }
        if (sessions.find(session.id) !== session || session.turnCount || session.queue?.length || session.archived ||
            session.stopping || session.workflow || session.taskId || session.parentId || session.continuedTo) {
          fail(409, 'Пока открывалась задача, чат изменился. Проверьте адресата и повторите отправку.');
        }
        if (prompt) delivery.taskInput = prompt;
      }
    }
    if (first && !cut && !force && !Object.keys(scope).length) {
      if (!here && where && targetRequest(displayText ?? text)) {
        const plan = await planReleases(displayText ?? text, '', releaseScopeTask(displayText ?? text), null, where.id);
        if (plan.targets || plan.releaseWarning) {
          const result = await openReleaseInput(where, text, session, plan, session, scope, delivery);
          return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
            : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
        }
      }
      if (root && prepared?.workflow.harness) {
        const result = await routing.open(root, text, { ...prepared, model: session.model, keepOwner: here, taskInput: delivery.taskInput }, scope, session, delivery);
        return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
          : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
      }
      if (prepared && !session.routingId) {
        sessions.update(session.id, { workflow: prepared.workflow, approvalMode: prepared.approvalMode ?? session.approvalMode,
          ...(prepared.workflow.storage ? { includeDirs: [...(session.includeDirs || []), prepared.workflow.storage] } : {}) });
        return sessions.deliver(params.id, { ...delivery, from: 'user', text });
      }
    }
    const activeRelease = !!session.taskId && !!existingTask(session.taskId)?.targets?.length;
    if ((!here || activeRelease) && !cut && !force && !session.parentId && session.kind === 'chat' &&
        (targetRequest(displayText ?? text, { activeRelease }) || releaseContextReply(displayText ?? text))) {
      const task = releaseScopeTask(displayText ?? text, scope, session);
      const where = task && taskEntryWorkspace(session.cwd, session.workspaceId);
      if (where) {
        const plan = await planReleases(displayText ?? text, '', task, null, task.workspaceId ?? where.id);
        if (plan.targets || plan.releaseWarning) {
          const result = await openReleaseInput(where, text, session, plan, session, scope, delivery);
          return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
            : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
        }
      }
    }
    if (session.workflow?.harness && session.turnCount && !Object.keys(scope).length) {
      return deliverHere();
    }
    if (!root && Object.keys(scope).length) fail(409, 'Область маршрута задаётся только из общей папки');
    const continuation = !here && !cut && !force && (!sessions.isRunning(session.id) || Object.keys(scope).length > 0) &&
      routing.selectsContinuation(displayText ?? text, scope);
    if (root && !cut && !fullTaskCommand(text) && (continuation || !session.turnCount && (!session.routingId || session.workRoute?.state === 'selection_required'))) {
      const current = !session.turnCount ? session : null;
      const result = await routing.open(root, text, { agent: session.agent, model: session.model, approvalMode: session.approvalMode,
        keepOwner: here, taskInput: delivery.taskInput, ignoreImplicitTask: !continuation && hasTaskLink(text, config.integrations.tasks?.urlTemplate) },
        scope, current ?? (continuation ? session : null), delivery);
      if (clientMessageId != null) return routing.readMessage(session.id, clientMessageId);
      return { queued: !!result.session.queued, ...result.delivery, sessionId: result.session.id, routing: result.routing };
    }
    return deliverHere();
  }
  route('POST', '/api/sessions/:id/messages', async request => {
    pendingMessageRoutes++;
    try { return await submitMessage(request); }
    finally { pendingMessageRoutes--; }
  });
  // the agent's own «/context» answer as numbers (the ring's breakdown); slow on a cold agent, the UI has its own timeout
  route('GET', '/api/sessions/:id/clipboard/:clip', ({ params, query }) =>
    clipboardFile(sessions.attachmentsDir(params.id), params.clip, check(query, { sha: 'string' }).sha));
  route('GET', '/api/sessions/:id/context', ({ params, query }) => {
    for (const key of ['detail', 'refresh']) {
      if (query[key] !== undefined && !['0', '1'].includes(query[key])) fail(400, `${key} должен быть 0 или 1`);
    }
    return sessions.contextUsage(params.id, { detail: query.detail === '1', refresh: query.refresh === '1' });
  });
  route('POST', '/api/sessions/:id/answer', ({ params, body }) => {
    const answer = check(body, { questionId: 'string', answer: 'string?', skip: 'boolean?', expectedTurn: 'number' });
    const s = sessions.get(params.id);
    const selected = sessions.answerTaskChoice(s.id, answer);
    if (selected) return selected;
    if (s.peerChoice?.questionId === answer.questionId) return sessions.hooks.peerChoice(s, answer);
    if (s.releaseProposal?.questionId === answer.questionId) return answerReleaseProposal(s, answer);
    return answerRelease(s, answer) ?? routing.choose(s, answer) ?? sessions.answerQuestion(params.id, answer);
  });
  route('POST', '/api/sessions/:id/permission', ({ params, body }) => sessions.permission(params.id, check(body, { permissionId: 'string', optionId: 'string', note: 'string?' })));
  route('POST', '/api/sessions/:id/approval-delegation', ({ params, body }) => orch.setApprovalDelegation(params.id, check(body, { enabled: 'boolean' }).enabled));
  route('POST', '/api/sessions/:id/cancel-retry', ({ params }) => sessions.cancelRetry(params.id));
  route('POST', '/api/sessions/:id/continue-in-new-chat', async ({ params, body }) => {
    const session = sessions.get(params.id);
    if (!session.routingId || session.acpRecovery || body?.branch === true) return sessions.continueInNewChat(params.id, { branch: body?.branch === true });
    const root = routing.rootFor(session.cwd, session.workspaceId);
    if (!root || session.workRoute?.state === 'selection_required') fail(409, 'Укажите точный WorkRun для продолжения');
    return (await routing.open(root, 'Продолжи текущую работу', { agent: session.agent, model: session.model }, { workRunId: session.routingId }, session)).session;
  });
  route('POST', '/api/sessions/:id/stop', ({ params }) => sessions.stop(params.id, { byUser: true }));
  route('POST', '/api/sessions/:id/stop-team', ({ params, body }) =>
    orch.stopTeam(params.id, check(body, { planId: 'string', revision: 'number' })));
  route('GET', '/api/sessions/:id/turn-prs', async ({ params, query, req }) => {
    if (decodeURIComponent(req.url.split('/')[3]) !== params.id) fail(409, 'Чат изменился.');
    const session = sessions.get(params.id);
    const turn = Number(query.turn);
    const current = s => s.id === params.id && s.kind === 'chat' && s.turnCount === turn &&
      s.status !== 'running' && !s.turnClosing;
    if (!Number.isSafeInteger(turn) || turn < 1) fail(400, 'Укажите номер хода.');
    if (!current(session)) fail(409, 'Ход изменился или ещё выполняется.');
    const items = await turnPulls({ config, session, messages: sessions.messages(params.id) });
    if (!current(sessions.get(params.id))) fail(409, 'Ход изменился.');
    return { sessionId: params.id, turn, items };
  });
  route('POST', '/api/sessions/:id/background/:messageId/stop', ({ params, req, body }) => {
    if (req.harnessActor || req.headers['x-harness-session'] !== undefined ||
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      fail(403, 'Остановить команду может только локальный пользователь.');
    }
    if (body && Object.keys(body).length) fail(400, 'Для остановки нужны только идентификаторы чата и сообщения.');
    // The router can follow a chat continuation. A stop request must name the actual owner.
    if (decodeURIComponent(req.url.split('/')[3]) !== params.id) fail(409, 'Чат изменился. Обновите список команд.');
    return sessions.stopBackgroundShell(params.id, params.messageId);
  });
  route('POST', '/api/sessions/:id/revive', ({ params, body }) => sessions.revive(params.id, check(body || {}, { expectedAttemptId: 'string?', expectedRetryAt: 'number?' }))); // «Повторить»: continue a broken chat
  // «Привязать задачу»: a tracker key or link (imported, else a local task with that key) bound to a chat that worked without one
  route('POST', '/api/sessions/:id/task', async ({ params, body }) => {
    check(body, { ref: 'string', rename: 'boolean?' });
    const s = sessions.get(params.id);
    if (s.kind !== 'chat' || s.virtual) fail(400, 'задачу можно привязать только к чату');
    const ref = body.ref.trim();
    const tracker = config.integrations.tasks;
    const key = bindingTaskKey(ref, tracker?.urlTemplate) || fail(400, 'Укажите один ключ задачи (например PROJ-123) или точную ссылку на неё');
    const matches = db.tasks.filter(t => t.externalId === key);
    if (matches.length > 1) fail(409, 'Несколько карточек с этим ключом. Уточните привязку на доске.');
    let task = matches[0];
    if (!task && tracker?.enabled) task = await importIssue({ config, mcp, tasks, ref: tracker.urlTemplate ? key : ref }).catch(() => null);
    task ||= tasks.create({ title: key, externalId: key, ...(/^https?:\/\//.test(ref) ? { externalUrl: ref } : {}) }, 'user');
    return orch.bindTask(task, s, { rename: body.rename !== false });
  });
  route('DELETE', '/api/sessions/:id/queue/:qid', ({ params }) => sessions.view(sessions.unqueue(params.id, params.qid)));
  route('POST', '/api/sessions/:id/queue/reorder', ({ params, body }) =>
    sessions.view(sessions.reorderQueue(params.id, body ?? {})));
  route('POST', '/api/sessions/:id/queue/send', ({ params, body }) => sessions.view(sessions.sendQueue(params.id,
    check(body || {}, { interrupt: 'boolean?', targetId: 'string?', expectedTurn: 'number?', manualSend: 'boolean?' }))));
  route('GET', '/api/sessions/:id/delivery/:clientMessageId', ({ params }) => {
    sessions.get(params.id);
    return routing.readMessage(params.id, params.clientMessageId) ?? sessions.deliveryStatus(params.id, params.clientMessageId);
  });
  route('DELETE', '/api/sessions/:id/delivery/:clientMessageId', ({ params }) => {
    sessions.get(params.id);
    return routing.cancelMessage(params.id, params.clientMessageId) ?? sessions.cancelDelivery(params.id, params.clientMessageId);
  });
  route('POST', '/api/sessions/:id/restart', ({ params, body }) => sessions.restart(params.id, { keepContext: body?.keepContext === true }));
  route('GET', '/api/sessions/:id/log', ({ params }) => sessions.logTail(params.id));
  route('GET', '/api/sessions/:id/subagents', ({ params }) => sessions.subagents(params.id));
}
