// A person's message reaches a working agent without waiting for its step to end by itself (chat.steerAfterMs, see
// docs/ARCHITECTURE.md). The deadline cuts the step only when what still holds it is the calls waiting for sub-agents:
// those go on in the background (their results come as messages), and the notice tells the agent why its calls ended.

export const STEER_NOTICE = '[harness] Ход прерван: человек написал сообщение, и оно не должно ждать конца шага. Вызовы, которые ещё ждали, ты не получил — их работа идёт в фоне, итог придёт сообщением. Сообщение человека — следующим ходом.';

/**
 * The notice of the deadline (the `steer` of a queued message) for the turn started by that message. Only when the
 * deadline really cut the previous turn and the message is still the first of this turn: a turn after a stop the person
 * asked for, or a step that ended by itself, has no `steer`.
 * @param {{ steer?: object, steerAt?: number }} item the first queued item of the turn
 * @param {{ steerAt?: number }} r runtime of the session
 */
export const steerNotice = (item, r) => {
  const cut = item?.steer;
  if (!cut?.cut) return '';
  if (cut.checkpoint) return `${personCutNotice(cut.tail, cut.by)}
Сверь состояние рабочего дерева, фоновых задач и внешних операций. Результат прерванного хода может быть неизвестен. Не повторяй операции с неизвестным результатом. Исходные требования и адресные ответы доступны через read_chat_history (scope="requirements").`;
  if (!r?.steerAt || cut.at !== r.steerAt) return '';
  return cut.person ? personCutNotice(cut.tail, cut.by) : STEER_NOTICE;
};

/**
 * The person cut the step with their message («Сразу агенту»): the CLI's own record may hold a half-written answer and
 * nothing about why it stopped — the agent is told where it was and to go on from there, the message in mind.
 */
export const personCutNotice = (tail, by = 'person') => `[harness] Твой предыдущий ход прерван: ${by === 'report' ? 'пришли сообщения ниже (итог субагента или харнесса)' : 'человек отправил сообщения ниже'}, не дожидаясь конца шага.${tail ? ` Ты остановился на: ${tail}.` : ''} Учти их и продолжай задачу с того места, где остановился, если человек не просит другого.`;

export function steerInput({ text, steerText, agentMessage, planUserInput, reply, answerTo, liveAnswer }) {
  if (answerTo && liveAnswer) return { role: 'user', answerTo, ...liveAnswer };
  return agentMessage ? { role: 'agent', ...agentMessage, text } : { role: 'user', text: steerText ?? text, ...(reply && { replyTo: reply }), ...(planUserInput ? { intent: planUserInput } : {}) };
}

export function steerReply(token, items) {
  const skip = items.findLast(item => item.from === 'user' && item.skipTests !== undefined)?.skipTests;
  const policy = skip ? ' Пользователь просит не запускать тесты. Продолжи остальные действия без них.' : '';
  return `\n\n[harness] Сообщения к текущему ходу. Поле role определяет автора. Учти сообщения перед следующим действием. Сохрани выполненное и при необходимости обнови план.${policy}\n${JSON.stringify({ delivery: token, messages: items.map(steerInput) })}`;
}

// Advice can ride a successful final MCP reply. A question and explicit completion have their own turn semantics.
export const canCarryAdvice = tool => !['ask', 'worker_done'].includes(tool);

export function splitAdviceEcho(event, text, transport) {
  if (typeof event.output !== 'string' || !event.output.endsWith(text)) return null;
  let { output, resultBlocks } = event;
  output = output.slice(0, -text.length);
  if (resultBlocks) {
    const last = resultBlocks.at(-1);
    const block = last?.type === 'content' ? last.content : last;
    if (block?.type !== 'text' || block.text !== text) return null;
    resultBlocks = resultBlocks.slice(0, -1);
  }
  // ACP joins its content blocks with a newline before normalizing the tool result.
  if (transport === 'acp') output = output.replace(/\n$/, '');
  return { ...event, output, ...(resultBlocks && { resultBlocks }) };
}
