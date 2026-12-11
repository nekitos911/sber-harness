import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { checkArgs } from '../server/tool-arguments.js';
import { api, askAndWait, runAndWait } from '../mcp/harness-mcp.js';

test('nested schema validates exact integers, array bounds and scalar alternatives without echoing input', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['items'], properties: {
    items: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'object', required: ['offset', 'value'], properties: {
      offset: { type: 'integer', minimum: 0 }, value: { type: ['boolean', 'null'] },
    } } },
  } };
  checkArgs('example', schema, { items: [{ offset: 0, value: null }] });
  for (const bad of [[], { items: [] }, { items: [[], []] }, { items: [{ offset: -1, value: true }] },
    { items: [{ offset: 1.5, value: 'PRIVATE' }] }, { items: [{ offset: 2 }] }, { PRIVATE: 'secret' }]) {
    assert.throws(() => checkArgs('example', schema, bad), e => e.status === 400 && e.details.code === 'INVALID_ARGUMENTS' &&
      e.details.execution === 'not_executed' && !JSON.stringify(e.details).includes('PRIVATE'));
  }
});

test('ambiguous writes never retry on connection loss, unreadable success or an ambiguous retryable response', async t => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.url === '/lost') return res.destroy();
    if (req.url === '/partial') return res.end('incomplete');
    if (req.url === '/api/agent/worker_run' || req.url === '/api/agent/ask') return res.end('{"waitMs":150}');
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ retryable: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const saved = { ...process.env };
  Object.assign(process.env, { HARNESS_URL: 'http://127.0.0.1:' + server.address().port, HARNESS_TOKEN: 'fixture',
    HARNESS_SERVER_JSON: '', HARNESS_CREDENTIAL_EXCHANGE: '0' });
  t.after(() => {
    for (const key of ['HARNESS_URL', 'HARNESS_TOKEN', 'HARNESS_SERVER_JSON', 'HARNESS_CREDENTIAL_EXCHANGE']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  for (const route of ['/lost', '/partial', '/api/git/push', '/api/agent/send_message']) {
    await assert.rejects(api('POST', route, {}, { idempotent: true, until: Date.now() + 1000 }), e => e.details?.code === 'UNKNOWN_OUTCOME');
  }
  await assert.rejects(runAndWait('worker_run', { spec: 'test' }), e => e.details?.code === 'UNKNOWN_OUTCOME');
  await assert.rejects(askAndWait({ question: 'test?' }), e => e.details?.code === 'UNKNOWN_OUTCOME');
  assert.equal(calls, 6);
});
