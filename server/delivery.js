import { createHash } from 'node:crypto';

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(id);
export function deliveryKey(id) {
  if (!validId(id)) {
    throw Object.assign(new Error('clientMessageId: нужен идентификатор длиной от 8 до 100 символов'), { status: 400 });
  }
  return `m:${id}`;
}

export const deliveryHash = (text, cut, mode, agentMessage, reply) =>
  createHash('sha256').update(JSON.stringify(reply ? [text, cut, mode, { replyTo: reply.id, replyQuote: reply.excerpt ? reply.text : undefined }]
    : agentMessage ? [text, cut, mode, agentMessage] : [text, cut, mode])).digest('hex');

export const deliveryReceipt = ({ id, clientMessageId, state, at, via }) => ({ id, clientMessageId, state, at, ...(via ? { via } : {}) });

// Only ordinary, never-dispatched messages may take the place of a recovery continuation.
export function freshUserInput(item, records, finishedTurn) {
  const mode = item.deliveryMode ?? 'queue';
  if (item.from !== 'user' || item.agentMessage || item.answerTo || item.reply || item.intent || item.planUserInput ||
      item.recorded || item.recoveryReadOnly || item.cut || item.steer ||
      (item.inBandTurn && item.inBandTurn !== finishedTurn) || (item.promptSteerTurn && item.promptSteerTurn !== finishedTurn) ||
      (mode !== 'queue' && !(finishedTurn && mode === 'steer')) ||
      item.executionText || item.afterNativeStep || !validId(item.clientMessageId) || !item.text?.trim() ||
      item.text.trimStart().startsWith('/')) return false;
  const receipt = records?.[deliveryKey(item.clientMessageId)];
  return receipt?.state === 'queued' && !receipt.via && receipt.id === item.id &&
    receipt.clientMessageId === item.clientMessageId && receipt.hash === deliveryHash(item.text, false, mode);
}

// The outcome is still unknown. Only the relationship to the retired process
// changes, never the public receipt or the deduplication decision.
export function detachRetiredReceipts(s, records, messages) {
  const turn = s.acpRecovery ? s.acpRecovery.turn : s.acpRecoveryCheckpoint?.turn;
  const verified = s.lastRecovery;
  if (!records || !s.id || !s.externalSessionId || !verified?.attemptId || !Number.isSafeInteger(verified.verifiedAt) ||
      verified.providerId !== s.externalSessionId || !Number.isSafeInteger(turn) || turn < 1 ||
      !Number.isSafeInteger(verified.turn) || turn >= verified.turn) return;
  if (!Array.isArray(s.providerAliases)) return;
  const retired = s.providerAliases.filter(alias => alias?.turn === turn);
  if (retired.length !== 1 || typeof retired[0].id !== 'string' || !retired[0].id || retired[0].id === s.externalSessionId) return;
  if (s.acpRecovery) {
    if (verified.attemptId !== s.acpRecovery.attemptId) return;
  } else {
    // Older databases have no per-receipt marker. Require an adjacent
    // checkpoint and the same successfully reloaded replacement session.
    if (verified.turn !== turn + 1 || !Number.isSafeInteger(retired[0].retiredAt) ||
        !Number.isSafeInteger(verified.startedAt) || retired[0].retiredAt > verified.startedAt ||
        verified.startedAt > verified.verifiedAt) return;
  }
  for (const msg of messages) {
    if (msg.turn !== turn || msg.kind !== 'user' || msg.from !== 'user' || msg.answerTo || msg.imported || msg.provenance ||
        msg.agentMessage || msg.deliveryState !== 'unknown_delivery' || !msg.queueId || !validId(msg.clientMessageId)) continue;
    const receipt = records[deliveryKey(msg.clientMessageId)];
    if (receipt?.state !== 'unknown_delivery' || receipt.via || receipt.id !== msg.queueId ||
        receipt.clientMessageId !== msg.clientMessageId) continue;
    receipt.retiredAcp = { owner: s.id, providerId: retired[0].id };
  }
}

export function holdsAcpReceipt(record, sid, externalId) {
  if (record.state !== 'unknown_delivery') return false;
  const prior = record.retiredAcp;
  return typeof prior?.providerId !== 'string' || !prior.providerId || prior.owner !== sid || prior.providerId === externalId;
}
