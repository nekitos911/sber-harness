import { createHash } from 'node:crypto';
import path from 'node:path';
import { satisfiesMcp } from './required-mcp.js';
import { redactHistory } from './acp-recovery.js';
import { turnBriefInstructions } from './agent-instructions.js';
import { openVerificationIssues } from './orchestration-evidence.js';
import { turnBriefIntent } from './workflow-intent.js';
import { insidePath, samePath } from './workspace-paths.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const own = (messages) => messages.flatMap((m) => {
  if (m.kind === 'user' && (!m.from || m.from === 'user') && !m.imported && !m.answerTo && typeof m.text === 'string') return [m];
  if (m.kind === 'question' && m.question?.source === 'harness' && !m.question.originSessionId && typeof m.question.answer === 'string') {
    return [{ ...m, text: m.question.answer }];
  }
  return [];
});
const slash = (text) => /^\s*\//.test(text);
const keyBlock = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const token = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:live|proj)-[A-Za-z0-9_-]{16,}|AKIA[A-Z\d]{16})\b/;

export const TURN_BRIEF_BYTES = 3200;
const briefFact = (text, limit) => {
  if (typeof text !== 'string' || keyBlock.test(text) || token.test(text)) return '';
  const clean = redactHistory(text).replace(/\s+/gu, ' ').trim();
  return clean.length <= limit ? clean : clean.slice(0, limit) + '…';
};

export function turnWorkBrief(session, items, db, messages, turn) {
  if (session.parentId || session.ephemeral || session.workflowVerifier || session.investigationOnly ||
      session.workflow?.intent === 'draft-sdd' || session.workRoute?.strategy === 'direct') return '';
  const item = items.at(-1);
  if (item?.from !== 'user' || item.answerTo || item.cut || item.steer?.cut ||
      item.options && Object.keys(item.options).length || items.some((entry) => slash(entry.executionText ?? entry.text))) return '';
  const linkedRun = db.workRuns?.[session.routingId];
  const run = linkedRun?.owner === session.id ? linkedRun : null;
  const intent = turnBriefIntent(item.displayText ?? item.text, {
    crossRepo: turn === 1 && run?.workspaceIds?.length > 1,
  });
  if (!intent) return '';
  const treePath = session.worktreePath ?? session.cwd;
  const task = db.tasks.find((task) => task.id === (session.taskId ?? run?.taskId) &&
    (session.atRoot || !task.workspaceId || !session.workspaceId || task.workspaceId === session.workspaceId ||
      treePath && task.worktrees?.some((tree) => tree.path && samePath(tree.path, treePath))));
  const plan = Object.values(db.orchestrationPlans ?? {}).find((entry) => entry.owner === session.id);
  const native = db.nativeWorkflows?.[session.id];
  const issues = openVerificationIssues(native ?? {});
  const past = messages.slice(-100).filter((message) => message.turn < turn && !message.imported &&
    (!message.sessionId || message.sessionId === session.id));
  const decisions = past.filter((entry) => entry.kind === 'question' && entry.question?.answeredBy === 'user' &&
    !entry.question.originSessionId && entry.question.source !== 'routing' && entry.question.text && typeof entry.question.answer === 'string').slice(-2).reverse();
  const hasWork = !!(task || plan?.nodes.length || native?.coverage || issues.length || decisions.length);

  const blocks = ['[harness] Контекст хода', turnBriefInstructions(intent, hasWork)];
  let bytes = Buffer.byteLength(blocks.join('\n'));
  const seen = new Set();
  const original = item.executionText ?? item.text;
  const originalLine = original.replace(/\s+/gu, ' ');
  const add = (label, value, limit = 260) => {
    const fact = briefFact(value, limit);
    if (!fact || seen.has(fact) || originalLine.includes(fact.endsWith('…') ? fact.slice(0, -1) : fact)) return;
    const line = label + ' ' + JSON.stringify(fact);
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > TURN_BRIEF_BYTES) return;
    blocks.push(line);
    seen.add(fact);
    bytes += size;
  };
  add('Чат:', session.id);
  if (run) add('WorkRun:', [run.id, run.revision != null && `ревизия ${run.revision}`].filter(Boolean).join(' — '));
  if (!session.atRoot) add('Рабочая папка:', treePath, 420);
  else {
    for (const id of (run?.workspaceIds ?? []).slice(0, 3)) {
      add('Привязанный репозиторий:', run.workspaceBindings?.[id]?.tree ?? db.workspaces.find((ws) => ws.id === id)?.path, 420);
    }
  }
  if (task) {
    add('Задача:', [task.externalId ?? task.id, task.title].filter(Boolean).join(' — '));
    if (task.review?.state === 'changes_requested') add('Состояние ревью:', 'Запрошены изменения по связанной задаче');
  }
  if (intent === 'remaining' && !plan && Array.isArray(session.planOpen)) {
    for (const step of session.planOpen.slice(0, 4)) add('Незакрытый шаг этого чата (сверь актуальность):', step, 160);
  }
  for (const issue of issues.slice(0, 3)) {
    add('Открытое замечание проверки:', [issue.key, issue.requirementId].filter(Boolean).join(' — '));
  }
  for (const { question: { text, answer } } of decisions) {
    add('Прежнее решение пользователя:', text + ' → ' + answer);
  }
  if (task) {
    add('Сохранённое описание задачи:', task.description, 440);
    for (const source of (task.documentSources ?? []).slice(0, 4)) {
      add('Источник задачи:', [source.kind, source.status, source.path].filter(Boolean).join(' — '), 420);
    }
    if (session.atRoot) for (const tree of (task.worktrees ?? []).slice(0, 2)) {
      add('Рабочее дерево задачи:', tree.path, 420);
    }
  }
  for (const requirement of (native?.coverage?.requirements ?? []).slice(0, 3)) {
    add('Ранее подтверждённый критерий:', requirement.criterion);
  }
  for (const node of (plan?.nodes ?? []).filter((entry) => entry.state === 'accepted').slice(0, 3)) {
    add('Ранее принятый узел:', node.goal);
  }
  for (const message of past.filter((entry) => entry.kind === 'tool' && entry.tool?.status === 'ok' &&
    /^(?:edit|replace|write_file|writefile|write|multiedit|apply_patch|create_file|str_replace\w*)$/i.test(entry.tool.name)).slice(-4).reverse()) {
    const input = message.tool.input;
    const file = input?.file_path ?? input?.absolute_path ?? input?.path;
    if (typeof file !== 'string' || file.split(/[\\/]/u).includes('..')) continue;
    const scoped = session.atRoot
      ? path.isAbsolute(file) && Object.values(run?.workspaceBindings ?? {}).some((binding) => binding.tree && insidePath(binding.tree, file))
      : !path.isAbsolute(file) || treePath && insidePath(treePath, file);
    if (scoped) add('Файл ранее успешной правки в этом чате:', file);
  }
  return blocks.join('\n');
}

export function briefMessages(session, messages) {
  if (!session?.routingId || session.launcherId !== 'gigacode' || session.workRoute?.strategy === 'direct') return [];
  if (session.workflow && !session.workflow.harness) return [];
  const originals = own(messages);
  if (!originals.length || slash(originals[0].text) || slash(originals.at(-1).text)) return [];
  return originals.filter((message) => !slash(message.text));
}

export function inspectBrief(session, messages) {
  const sources = briefMessages(session, messages);
  return sources.length ? sources.slice(-12).map((m) => ({ messageId: m.id, turn: m.turn, lines: m.text.split('\n').length, ...(m.kind === 'question' ? { answer: true } : {}) })) : null;
}

function quoteReader(messages) {
  const sources = new Map(messages.map((message) => [message.id, message]));
  // Keep parsed lines only for this call: dispatch must recheck the current messages.
  const parsed = new Map();
  function parse(source) {
    if (!parsed.has(source)) parsed.set(source, { lines: source.text.split('\n'), hasKey: keyBlock.test(source.text) });
    return parsed.get(source);
  }
  function readQuote(ref) {
    const source = sources.get(ref.messageId);
    if (!source) fail(400, 'Источник должен быть сообщением пользователя в этом WorkRun');
    const { lines, hasKey } = parse(source);
    if (ref.toLine > lines.length) fail(400, 'Диапазон строк выходит за пределы сообщения');
    const text = lines.slice(ref.fromLine - 1, ref.toLine).join('\n');
    if (!text.trim() || hasKey || redactHistory(text) !== text || token.test(text)) {
      fail(409, 'Фрагмент пуст или содержит чувствительные данные. Укажите безопасные строки');
    }
    return text;
  }
  return { sources, parse, readQuote };
}

export function bindBrief(session, messages, nodes) {
  const originals = briefMessages(session, messages);
  const strip = ({ sourceRefs, hypotheses, ...node }) => node;
  if (!originals.length) return nodes.map(strip);
  if (messages.some((m) => m.kind === 'question' && m.question?.source === 'harness' && !m.question.originSessionId &&
    !m.question.optional && !m.question.answered && !m.question.answer)) fail(409, 'Сначала нужно получить ответ на уточнение');
  const { readQuote } = quoteReader(originals);
  return nodes.map((node) => {
    if (node.kind === 'integration' || !node.sourceRefs?.length) return strip(node);
    let bytes = 0;
    const sourceRefs = node.sourceRefs.map((ref) => {
      const text = readQuote(ref);
      bytes += Buffer.byteLength(text);
      if (bytes > 8000) fail(409, `Выберите относящиеся к узлу ${node.id} строки, до 8000 байт`);
      const digest = sha(text);
      if (ref.digest && ref.digest !== digest) fail(409, 'Фрагмент изменился. Проверьте строки перед передачей исполнителю');
      return { ...ref, digest };
    });
    if ([node.goal, ...node.acceptance, ...(node.hypotheses ?? [])].some((text) => redactHistory(text) !== text || token.test(text) || keyBlock.test(text))) {
      fail(409, `План узла ${node.id} содержит чувствительные данные`);
    }
    return { ...node, sourceRefs };
  });
}

export function workerBrief(messages, node) {
  if (!node.sourceRefs?.length) return '';
  const { readQuote } = quoteReader(own(messages));
  let bytes = 0;
  const quotes = new Set();
  for (const ref of node.sourceRefs) {
    const text = readQuote(ref);
    bytes += Buffer.byteLength(text);
    if (bytes > 8000) fail(409, 'Выберите относящиеся к узлу строки, до 8000 байт');
    if (!ref.digest || sha(text) !== ref.digest) fail(409, 'Источник изменился после допуска плана');
    quotes.add(`Сообщение ${ref.messageId}, строки ${ref.fromLine}–${ref.toLine}:\n${text}`);
  }
  return [
    `Фрагменты сообщений пользователя для этого узла, ревизия ${node.attemptRevision}. Формулировка узла дополняет их. Соблюдай исходные ограничения; при несовместимых уточнениях остановись и сообщи координатору.\n${[...quotes].join('\n\n')}`,
    node.hypotheses?.length && `Гипотезы для проверки (не требования):\n${node.hypotheses.map((item) => '- ' + item).join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

function replacement(source) {
  if (source.kind !== 'user' || /^(?: {4}|\t)/.test(source.text)) return null;
  const match = /^(?:замени(?:те|ть)?\s+требование\s+[«"]([^»"\n]+)[»"]\s+на\s+[«"]([^»"\n]+)[»"]|replace\s+requirement\s+"([^"\n]+)"\s+with\s+"([^"\n]+)")[.!]?$/iu.exec(source.text.trim());
  return match && { before: match[1] ?? match[3], after: match[2] ?? match[4] };
}

function retirementTarget(source) {
  if (/^(?: {4}|\t)/.test(source.text)) return null;
  const text = source.text.trim();
  if (source.kind === 'question') {
    if (!/^(?:да|подтверждаю)[.!]?$/iu.test(text)) return null;
    const match = /^Отменить требование\s+(?:«([^«»\n]+)»|"([^"\n]+)")\?$/iu.exec(source.question.text?.trim() ?? '');
    return match?.[1] ?? match?.[2] ?? null;
  }
  if (/[\r\n?]/.test(text)) return null;
  return /^(?:отмени(?:те|ть)?|убери(?:те)?|сними(?:те)?)\s+требование\s+(.+)$/iu.exec(text)?.[1] ??
    /^требование\s+(.+)\s+больше не нужно[.!]?$/iu.exec(text)?.[1] ?? null;
}

// The same owner decision is replayed for coverage, explicit goals and plan revisions.
function conditionKey(text) {
  const label = text.trim().replace(/[.!]+$/u, '').trimEnd();
  const quoted = /^(?:«([^«»]+)»|"([^"]+)")$/u.exec(label);
  return (quoted?.[1] ?? quoted?.[2] ?? label).trim().replace(/[.!]+$/u, '').trimEnd().toLowerCase();
}

// Only standalone, explicitly marked conditions in the person's own brief. Examples inside code/quotes stay examples.
export function explicitGoalConditions(messages, taskText = '', acceptedCriteria = [], previous = [], plan) {
  const conditions = new Map(previous.map((condition) => [conditionKey(condition.criterion), condition]));
  const accepted = new Map(acceptedCriteria.map((text) => [conditionKey(text), text]));
  function add(text, messageId) {
    let fence;
    for (const [i, line] of text.split('\n').entries()) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) { if (!fence) fence = marker; else if (marker.startsWith(fence)) fence = null; continue; }
      if (fence || /^(?: {4}|\t| {0,3}>)/.test(line)) continue;
      const marked = /^ {0,3}(?:[-*] )?(?:обязательно|обязательное условие|критерий при[её]мки|required|must):\s*(\S[^\n]*)$/iu.exec(line)?.[1]?.trim();
      const plain = line.replace(/^ {0,3}(?:[-*] )?/, '');
      const criterion = marked ?? (!/^\s*(?:>|\x60)/.test(plain) && accepted.get(conditionKey(plain)));
      if (criterion && criterion.length <= 500 && !criterion.endsWith('?') && !keyBlock.test(criterion) && !token.test(criterion) &&
        redactHistory(criterion) === criterion) conditions.set(conditionKey(criterion), { criterion, messageId, line: i + 1 });
    }
  }
  if (taskText) add(taskText, null);
  const clarified = Object.values(plan?.clarifications ?? {}).filter((event) => event.forwarded && event.at && event.text).map((event) =>
    ({ kind: 'user', from: 'user', id: event.id, text: event.text, at: event.at }));
  const sources = [...own(messages), ...clarified].sort((a, b) =>
    (a.question?.answeredAt ?? a.at ?? 0) - (b.question?.answeredAt ?? b.at ?? 0));
  for (const source of sources) {
    if (source.kind === 'question' ? source.question.answeredBy !== 'user' : source.from !== 'user') continue;
    const change = replacement(source);
    if (change && change.after.length <= 500 && redactHistory(change.after) === change.after && !keyBlock.test(change.after) && !token.test(change.after) &&
      conditions.delete(conditionKey(change.before))) {
      conditions.set(conditionKey(change.after), { criterion: change.after, messageId: source.id, line: 1 });
      continue;
    }
    const target = retirementTarget(source);
    if (target) conditions.delete(conditionKey(target));
    else if (source.kind === 'user') add(source.text, source.id);
  }
  return [...conditions.values()];
}

export const goalCriteria = (node) => [(node.goal ?? '').split('\n')[0], ...(node.acceptance ?? [])];
const representsGoal = (node, label) => goalCriteria(node).some((item) => conditionKey(item) === conditionKey(label));

function verifiedGoalResult(node) {
  const evidence = node.evidence;
  if (!evidence) return false;
  const snapshots = evidence.candidates ?? [];
  if (evidence.review === 'APPROVED' && evidence.checks?.some((check) =>
    snapshots.some((tree) => tree.fingerprint === check.fingerprint && tree.head === check.head && tree.cwd === check.cwd))) return true;
  if (node.kind === 'integration' && evidence.checks?.some((check) => check.ok && check.state === 'passed' &&
    snapshots.some((tree) => tree.fingerprint === check.fingerprint && tree.head === check.head))) return true;
  return !!(evidence.trust && evidence.checks?.length || evidence.requiredMcp?.some((fact) =>
    satisfiesMcp(fact) && fact.attemptId === node.attemptId && fact.observation));
}

export function assertGoalResults(plan, conditions, coverage, finalReport = false) {
  if (!plan) return;
  for (const { criterion, messageId, line } of conditions) {
    const bound = (coverage?.requirements ?? []).filter((item) => item.sourceRefs.some((ref) =>
      ref.messageId === messageId && ref.fromLine <= line && line <= ref.toLine));
    if (!plan.nodes.some((node) => node.state === 'accepted' && !node.unknown && !node.clarification && (!finalReport || verifiedGoalResult(node)) &&
      (representsGoal(node, criterion) ||
        bound.some((item) => node.requirementIds?.includes(item.id) && node.acceptance.includes(item.criterion))))) {
      fail(409, 'Отсутствует подтверждённый результат по исходному условию: ' + criterion);
    }
  }
}

// A revision may move a declared prerequisite. Its surviving consumers must still depend on an equivalent check.
export function guardGoalRevision(plan, nodes, messages, negative = () => false, created = () => undefined) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outstanding = new Map();
  const ancestors = (id) => {
    const seen = new Set();
    function visit(key) {
      if (seen.has(key) || !byId.has(key)) return;
      seen.add(key);
      byId.get(key).dependencies.forEach(visit);
    }
    visit(id);
    return [...seen].map((key) => byId.get(key));
  };
  const oldSpecs = JSON.parse(plan.signature);
  const oldById = new Map(oldSpecs.map((s) => [s.id, s]));
  const decisions = own(messages).filter((m) => !m.imported && (!m.sessionId || m.sessionId === plan.owner) &&
    (m.kind === 'question' ? m.question.answeredBy === 'user' : m.from === 'user')).map((m) => ({ at: m.kind === 'question' ? m.question.answeredAt : m.at, target: retirementTarget(m), change: replacement(m) })).filter((d) => d.target || d.change);
  const mcpLabel = (req) => req.server + '/' + (req.tool ?? '*') + (req.purpose === 'report' ? ' [report]' : '') +
    (req.artifactPath ? ' ' + req.artifactPath : '') + (req.operation ? ' (' + req.operation + ')' : '') +
    (req.expect ? ' ' + req.expect.path.join('.') + '=' + JSON.stringify(req.expect.value) : '');
  const labels = new Map();
  for (const spec of oldSpecs) for (const label of new Set([...goalCriteria(spec), ...(spec.requiredMcp ?? []).map(mcpLabel)].map(conditionKey))) {
    labels.set(label, 1 + (labels.get(label) ?? 0));
  }
  for (const prior of plan.nodes) {
    const spec = oldById.get(prior.id);
    const obligations = [];
    for (const req of spec.requiredMcp ?? []) {
      const label = mcpLabel(req);
      obligations.push({ label, satisfied: (n) => n.requiredMcp?.some((r) =>
        r.server === req.server && r.purpose === req.purpose && (!req.tool || r.tool === req.tool) &&
        (!req.artifactPath || r.artifactPath === req.artifactPath) && (!req.operation || r.operation === req.operation) &&
        (!req.expect || JSON.stringify(r.expect) === JSON.stringify(req.expect))) });
    }
    for (const { criterion } of plan.goalConditions ?? []) {
      if (representsGoal(spec, criterion)) obligations.push({ label: criterion, satisfied: (n) => representsGoal(n, criterion) });
    }
    const failures = new Set([...(negative(prior) ? spec.acceptance : []), ...(prior.state !== 'accepted' ? prior.priorFailureCriteria ?? [] : [])]);
    if (failures.size) {
      for (const criterion of failures) obligations.push({ failure: true, label: criterion, satisfied: (n) => (n.id === spec.id || spec.taskId && n.taskId === spec.taskId) && n.acceptance.includes(criterion) && n.access === spec.access });
    }
    if (!obligations.length) continue;
    const floor = prior.goalAdmittedAt ?? created(prior) ?? Infinity;
    const scoped = plan.clarifications?.[prior.clarification];
    const retirement = scoped?.nodeId === prior.id && scoped.attemptId === prior.attemptId && retirementTarget({ kind: 'user', text: scoped.text });
    const consumers = oldSpecs.filter((n) => n.dependencies.includes(prior.id) && byId.has(n.id));
    const groups = consumers.map((n) => ancestors(n.id));
    if (byId.has(prior.id)) groups.push(ancestors(prior.id));
    if (!groups.length) groups.push(nodes);
    for (const { label, satisfied, failure } of obligations) {
      if (groups.every((group) => group.some((n) => n.workspaceId === spec.workspaceId && satisfied(n)))) {
        if (failure) {
          const owner = nodes.find((n) => n.workspaceId === spec.workspaceId && satisfied(n));
          if (!outstanding.has(owner.id)) outstanding.set(owner.id, new Set());
          outstanding.get(owner.id).add(label);
        }
        continue;
      }
      const matches = (target) => target && (conditionKey(target) === conditionKey(prior.id + ': ' + label) ||
        labels.get(conditionKey(label)) === 1 && conditionKey(target) === conditionKey(label));
      const scopedChange = scoped?.nodeId === prior.id && scoped.attemptId === prior.attemptId && replacement({ kind: 'user', text: scoped.text });
      const supersedes = (change) => change && groups.every((group) => group.some((n) => n.workspaceId === spec.workspaceId && representsGoal(n, change.after)));
      if (retirement && conditionKey(retirement) === conditionKey(label) ||
        scopedChange && conditionKey(scopedChange.before) === conditionKey(label) && supersedes(scopedChange) ||
        decisions.some((d) => d.at > floor && (matches(d.target) || matches(d.change?.before) && supersedes(d.change)))) continue;
      fail(409, 'Ревизия теряет обязательное условие узла ' + prior.id + ': ' + label);
    }
  }
  return outstanding;
}

function retirementDigest(source) {
  return sha(JSON.stringify([source.text, source.question?.text]));
}

export function prepareCoverage(messages, user, previous, input, workspaces = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Нужен объект покрытия требований');
  const { sources, parse, readQuote } = quoteReader(own(messages).filter((message) => message.kind === 'user'
    ? !message.queueId || user?.includes(message.queueId)
    : message.question.answeredBy === 'user'));
  const requiredSources = [...sources.values()].filter((message) => message.kind === 'user');
  const requirements = new Map((previous?.requirements ?? []).map((item) => [item.id, item]));
  const retired = [...(previous?.retired ?? [])];
  const context = [...(previous?.context ?? [])];
  const bound = new Map();
  const idPattern = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
  const safe = (value) => typeof value === 'string' && value.trim() && value.length <= 500 &&
    redactHistory(value) === value && !token.test(value) && !keyBlock.test(value);
  const list = (value, limit = 48) => {
    if (value == null) return [];
    if (!Array.isArray(value) || value.length > limit) fail(400, 'Неверный перечень покрытия требований');
    return value;
  };
  function bind(ref, quote = false) {
    const source = sources.get(ref?.messageId);
    if (!source) fail(400, 'В coverage нужен messageId исходного сообщения пользователя. Сверь briefSources в inspect_context и read_chat_history(scope="requirements").');
    const lines = parse(source).lines.length;
    if (!Number.isSafeInteger(ref.fromLine) || !Number.isSafeInteger(ref.toLine) ||
      ref.fromLine < 1 || ref.fromLine > ref.toLine || ref.toLine > lines) {
      fail(400, `В coverage для ${source.id} укажи целые числа 1 ≤ fromLine ≤ toLine ≤ ${lines}. Обе границы включены.`);
    }
    const { messageId, fromLine, toLine } = ref;
    if (!bound.has(messageId)) bound.set(messageId, new Set());
    for (let line = fromLine; line <= toLine; line++) bound.get(messageId).add(line);
    if (!quote) return { messageId, fromLine, toLine };
    const digest = sha(readQuote(ref));
    if (ref.digest && ref.digest !== digest) fail(409, 'Источник требования изменился');
    return { messageId, fromLine, toLine, digest };
  }
  for (const decision of list(input.retire)) {
    const source = sources.get(decision?.messageId);
    const item = requirements.get(decision?.id);
    const change = source && replacement(source);
    if (change && !list(input.requirements).some((entry) => typeof entry?.criterion === 'string' &&
      conditionKey(entry.criterion) === conditionKey(change.after) && entry.sourceRefs?.some((ref) => ref.messageId === source.id))) {
      fail(409, 'Привяжите новое требование к подтверждённой замене пользователя');
    }
    const target = source && (change?.before ?? retirementTarget(source));
    const matches = target ? [...requirements.values(), ...retired].filter((prior) =>
      [prior.criterion, ...prior.sourceRefs.map(readQuote)].some((text) => conditionKey(text) === conditionKey(target))) : [];
    const legacy = target && source.kind === 'user' && source.text.trim() === 'Отменить требование ' + item?.id;
    if (!item || !source || previous?.seen.includes(source.id) || !legacy && (matches.length !== 1 || matches[0].id !== item.id)) {
      fail(409, 'Нужно новое однозначное решение владельца об отмене конкретного требования');
    }
    requirements.delete(item.id);
    retired.push({ ...item, messageId: source.id, decisionDigest: retirementDigest(source) });
  }
  for (const entry of list(input.requirements)) {
    if (!entry || !idPattern.test(entry.id ?? '') || !safe(entry.criterion) || !entry.sourceRefs?.length) fail(400, 'Нужны ID, проверяемый критерий и строки требования');
    const item = { id: entry.id, criterion: entry.criterion.trim(), sourceRefs: list(entry.sourceRefs, 12).map((ref) => bind(ref, true)) };
    const old = requirements.get(item.id);
    if (retired.some((prior) => prior.id === item.id) || old && JSON.stringify(old) !== JSON.stringify(item)) {
      fail(409, 'Сохраните прежний критерий ' + item.id + ' или получите явную отмену от пользователя');
    }
    requirements.set(item.id, item);
  }
  if (!requirements.size || requirements.size + retired.length > 120) fail(409, 'Нужен ограниченный перечень существенных требований');
  for (const item of list(input.context)) {
    if (!safe(item?.reason)) fail(400, 'Укажите, почему строки не являются требованием');
    context.push({ ref: bind(item.ref), reason: item.reason.trim() });
  }
  if (context.length > 120) fail(409, 'Слишком много фрагментов контекста');
  if (list(input.unknown).length) fail(409, 'Остались неуточнённые строки постановки');
  for (const item of [...requirements.values(), ...retired]) {
    item.sourceRefs.forEach((ref) => bind(ref, true));
    if (item.messageId) {
      const decision = sources.get(item.messageId);
      if (!decision || (item.decisionDigest ? retirementDigest(decision) !== item.decisionDigest :
        decision.text.trim() !== 'Отменить требование ' + item.id)) fail(409, 'Подтверждение отмены изменилось');
      bind({ messageId: decision.id, fromLine: 1, toLine: parse(decision).lines.length });
    }
  }
  context.forEach(({ ref }) => bind(ref));
  for (const source of requiredSources) {
    const missing = parse(source).lines.findIndex((line, index) => line.trim() && !bound.get(source.id)?.has(index + 1));
    if (missing !== -1) fail(409, 'Не учтено сообщение ' + source.id + ', строка ' + (missing + 1));
  }
  for (const { criterion, messageId, line } of explicitGoalConditions([...sources.values()])) {
    if (![...requirements.values()].some((item) => item.sourceRefs.some((ref) =>
      ref.messageId === messageId && ref.fromLine <= line && line <= ref.toLine))) {
      fail(409, 'Обязательное условие осталось только в контексте: ' + criterion);
    }
  }
  const decision = input.compatibility ?? previous?.compatibility;
  if ((workspaces.length > 1 || decision) && (!decision || !['required', 'independent'].includes(decision.mode) || !safe(decision.reason) ||
    decision.mode === 'required' && !workspaces.includes(decision.workspaceId))) {
    fail(409, 'Укажите coverage.compatibility с mode="required" для совместной проверки или "independent" для независимых проектов. Нужна причина в reason, для required также workspaceId из workspaceIds.');
  }
  if (previous?.compatibility?.mode === 'required' && decision?.mode !== 'required') fail(409, 'Сохраните ранее назначенную проверку совместимости');
  const comparisons = list(decision?.comparisons, 16).map((item) => {
    if (decision.mode !== 'required' || !requirements.has(item?.requirementId) || item.left?.workspaceId === item.right?.workspaceId) {
      fail(400, 'Сравнение должно относиться к действующему требованию и двум разным репозиториям');
    }
    const sides = [item.left, item.right].map((side) => {
      if (!workspaces.includes(side?.workspaceId) || typeof side.path !== 'string' || side.path.length > 500 ||
        side.path.split('/').some((part) => !part || part.startsWith('.') || /[\\:<>"|?*\x00-\x1f]|[ .]$/.test(part))) {
        fail(400, 'Нужен безопасный путь к контракту относительно репозитория');
      }
      return { workspaceId: side.workspaceId, path: side.path };
    });
    return { requirementId: item.requirementId, left: sides[0], right: sides[1] };
  });
  const compatibility = decision && { mode: decision.mode, reason: decision.reason.trim(),
    ...(decision.mode === 'required' ? { workspaceId: decision.workspaceId } : {}), ...(comparisons.length ? { comparisons } : {}) };
  return { requirements: [...requirements.values()], retired, context, seen: [...sources.keys()], compatibility };
}

export function coverPlan(nodes, coverage) {
  const requirements = new Map(coverage.requirements.map((item) => [item.id, item]));
  const assigned = new Map();
  const covered = nodes.map((node) => {
    const refs = new Map((node.sourceRefs ?? []).map((ref) => [JSON.stringify(ref), ref]));
    for (const id of node.requirementIds ?? []) {
      const item = requirements.get(id);
      if (!item || !node.acceptance.includes(item.criterion)) fail(409, 'Привяжите критерий требования ' + id + ' к узлу ' + node.id);
      if (!assigned.has(id)) assigned.set(id, new Set());
      assigned.get(id).add(node.workspaceId);
      if (!node.kind) for (const ref of item.sourceRefs) refs.set(JSON.stringify(ref), ref);
    }
    if (refs.size > 12) fail(409, 'Сократите ссылки на источники узла ' + node.id);
    return refs.size ? { ...node, sourceRefs: [...refs.values()] } : node;
  });
  const missing = [...requirements.keys()].filter((id) => !assigned.has(id));
  if (missing.length) fail(409, 'План пропускает требования: ' + missing.join(', '));
  const cross = [...assigned.values()].some((workspaces) => workspaces.size > 1) ||
    nodes.some((node) => node.access === 'write' && node.dependencies?.some((id) => nodes.some((dep) =>
      dep.id === id && dep.access === 'write' && dep.workspaceId !== node.workspaceId)));
  if (cross && coverage.compatibility?.mode !== 'required') fail(409, 'Связанные репозитории требуют проверки совместимости');
  if (coverage.compatibility?.comparisons?.length) {
    for (const [id, workspaces] of assigned) {
      if (workspaces.size < 2) continue;
      const matching = new Set(coverage.compatibility.comparisons.filter((item) => item.requirementId === id)
        .flatMap((item) => [item.left.workspaceId, item.right.workspaceId]));
      if ([...workspaces].some((workspaceId) => !matching.has(workspaceId))) fail(409, 'Сравнение не покрывает все репозитории требования ' + id);
    }
  }
  return covered;
}
