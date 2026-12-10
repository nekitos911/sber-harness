import { createHmac, randomUUID } from 'node:crypto';

export function makeMcpLease({ now = Date.now(), id = randomUUID(), ttlMs = 6 * 60 * 60 * 1000 } = {}) {
  return { id, expiresAt: now + ttlMs };
}

export function validMcpLease(lease, now = Date.now()) {
  return typeof lease?.id === 'string' && Number.isFinite(lease.expiresAt) && lease.expiresAt > now;
}

export function deriveMcpToken(secret, sessionId, id, purpose = 'attempt') {
  return createHmac('sha256', secret).update(JSON.stringify(['mcp', purpose, sessionId, id])).digest('hex');
}
