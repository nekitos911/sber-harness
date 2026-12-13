import { createHash } from 'node:crypto';

export function deliveryKey(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(id)) {
    throw Object.assign(new Error('clientMessageId: нужен идентификатор длиной от 8 до 100 символов'), { status: 400 });
  }
  return `m:${id}`;
}

export const deliveryHash = (text, cut, mode, agentMessage, reply) =>
  createHash('sha256').update(JSON.stringify(reply ? [text, cut, mode, { replyTo: reply.id, replyQuote: reply.excerpt ? reply.text : undefined }]
    : agentMessage ? [text, cut, mode, agentMessage] : [text, cut, mode])).digest('hex');

export const deliveryReceipt = ({ id, clientMessageId, state, at, via }) => ({ id, clientMessageId, state, at, ...(via ? { via } : {}) });
