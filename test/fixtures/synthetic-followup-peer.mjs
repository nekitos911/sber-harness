// Synthetic ACP peer for the contract tests and the local browser preview.
import fs from 'node:fs';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const fixture = fs.readFileSync(new URL('./gigacode.acp-followup.synthetic.ndjson', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
const observed = JSON.parse(fs.readFileSync(new URL('./gigacode.acp-followup.live.json', import.meta.url), 'utf8')).frames;
const sessionId = randomUUID();
let turns = 0;
let previous = null;
const send = (...frames) => process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/new') send({ jsonrpc: '2.0', id, result: { sessionId } });
  if (method === 'session/load') send({ jsonrpc: '2.0', id, result: {} });
  if (method !== 'session/prompt') continue;
  turns++;
  const current = params.sessionId;
  const prompt = params.prompt[0].text;
  const offer = { ...fixture[1], params: { ...fixture[1].params, sessionId: current, promptId: `${sessionId}:${turns}` } };
  if (prompt.includes('#followup-long') || prompt.includes('какие результаты ещё требуют внимания.')) offer.params.suggestion =
    'Покажи краткое резюме проверки и перечисли изменения в расчёте. Затем уточни, какие проверки запущены для рабочего дерева и какие результаты ещё требуют внимания.';
  const result = { ...fixture[0], id };
  const chunk = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: current,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Проверка синтетического диалога завершена.' } } } };
  if (prompt.includes('#followup-live')) {
    // Replay the observed pair, replacing only the synthetic connection's IDs.
    const notification = { ...observed[1], params: { ...observed[1].params, sessionId: current, promptId: offer.params.promptId } };
    previous = notification;
    send(chunk, { ...observed[0], id }, notification, notification);
    continue;
  }
  if (prompt.includes('#followup-none')) {
    send(chunk, result);
    continue;
  }
  if (prompt.includes('#followup-late')) {
    const late = { ...offer, params: { ...offer.params, promptId: `${sessionId}:late-from-turn-2`, suggestion: 'Устаревший текст' } };
    send(late, chunk, result, previous, late, offer);
    continue;
  }
  if (prompt.includes('#followup-bound')) {
    const foreign = { ...offer, params: { ...offer.params, promptId: `${sessionId}:wrong`, suggestion: 'Чужой ход' } };
    send(chunk, { ...result, result: { ...result.result, promptId: offer.params.promptId } }, foreign, offer);
    continue;
  }
  if (prompt.includes('#followup-trailing')) {
    send(chunk, result, offer, chunk);
    continue;
  }
  if (prompt.includes('#followup-expire')) {
    send(chunk, result);
    setTimeout(() => send(offer), 15_150);
    continue;
  }
  if (prompt.includes('#followup-invalid')) {
    send(chunk, offer, result, { ...offer, id: null },
      { ...offer, params: { ...offer.params, sessionId: 'other-session' } },
      { ...offer, params: { ...offer.params, v: 2 } });
    continue;
  }
  send(chunk, result, ...(turns < 2 ? [] : [offer, offer]));
}
