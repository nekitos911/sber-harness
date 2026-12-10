import { createHash } from 'node:crypto';
import { redactHistory } from './acp-recovery.js';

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

export const BRIEF_GUIDANCE = 'В goal и acceptance опиши цель и проверку. Предположения вынеси в hypotheses. Для дословных ограничений, путей и кода укажи sourceRefs на строки пользователя, нужные этому исполнителю. Учти уточнения. ID доступны в inspect_context, оригиналы в read_chat_history(scope="requirements"). Для answer считай строки ответа.';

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

function readQuote(ref, sources) {
  const source = sources.get(ref.messageId);
  if (!source) fail(400, 'Источник должен быть сообщением пользователя в этом WorkRun');
  const lines = source.text.split('\n');
  if (ref.toLine > lines.length) fail(400, 'Диапазон строк выходит за пределы сообщения');
  const text = lines.slice(ref.fromLine - 1, ref.toLine).join('\n');
  if (!text.trim() || keyBlock.test(source.text) || redactHistory(text) !== text || token.test(text)) {
    fail(409, 'Фрагмент пуст или содержит чувствительные данные. Укажите безопасные строки');
  }
  return text;
}

export function bindBrief(session, messages, nodes) {
  const originals = briefMessages(session, messages);
  const strip = ({ sourceRefs, hypotheses, ...node }) => node;
  if (!originals.length) return nodes.map(strip);
  if (messages.some((m) => m.kind === 'question' && m.question?.source === 'harness' && !m.question.originSessionId &&
    !m.question.optional && !m.question.answered && !m.question.answer)) fail(409, 'Сначала нужно получить ответ на уточнение');
  const sources = new Map(originals.map((message) => [message.id, message]));
  return nodes.map((node) => {
    if (node.kind === 'integration' || !node.sourceRefs?.length) return strip(node);
    let bytes = 0;
    const sourceRefs = node.sourceRefs.map((ref) => {
      const text = readQuote(ref, sources);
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
  const sources = new Map(own(messages).map((message) => [message.id, message]));
  const quotes = node.sourceRefs.map((ref) => {
    const text = readQuote(ref, sources);
    if (!ref.digest || sha(text) !== ref.digest) fail(409, 'Источник изменился после допуска плана');
    return `Сообщение ${ref.messageId}, строки ${ref.fromLine}–${ref.toLine}:\n${text}`;
  });
  return [
    `Фрагменты сообщений пользователя для этого узла, ревизия ${node.attemptRevision}. Формулировка узла дополняет их. Соблюдай исходные ограничения; при несовместимых уточнениях остановись и сообщи координатору.\n${quotes.join('\n\n')}`,
    node.hypotheses?.length && `Гипотезы для проверки (не требования):\n${node.hypotheses.map((item) => '- ' + item).join('\n')}`,
  ].filter(Boolean).join('\n\n');
}
