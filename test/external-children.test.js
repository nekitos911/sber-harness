import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { makeRepo, tmpDir, rmrf, startTestServer } from './helpers.js';
import { historyMessages, parseHistoryFile } from '../server/history.js';

const capture = name => fs.readFileSync(new URL('./fixtures/gigacode.' + name + '.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));

async function setup(t) {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const dir = path.join(temp, 'records', createHash('sha256').update(path.resolve(repo)).digest('hex'), 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const app = await startTestServer({ history: { adopt: true }, agents: { gigacode: { enabled: false },
    mock: { modelsDiscovery: null, history: { dirs: [dir] } } } });
  t.after(async () => { await app.close(); rmrf(temp); });
  await app.api('POST', '/api/workspaces', { path: repo });
  const sessions = async () => (await app.api('GET', '/api/state')).body.sessions;
  const messages = async id => (await app.api('GET', '/api/sessions/' + id + '/messages')).body;
  const save = async (rows, extra = {}) => {
    fs.writeFileSync(path.join(dir, 'session-outside.json'), JSON.stringify({ sessionId: 'external-1', cwd: repo,
      startTime: '2025-11-15T10:00:00Z', lastUpdated: new Date().toISOString(), ...extra, messages: rows }));
    const r = await app.api('POST', '/api/history/adopt');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return sessions();
  };
  return { app, save, repo, dir, messages, sessions };
}

const user = { type: 'user', content: 'Проверь изменения двумя агентами' };
const call = { type: 'assistant', message: { parts: [{ functionCall: { id: 'check-1', name: 'agent',
  args: { subagent_type: 'reviewer', prompt: 'Check the changes' } } }] } };
const answer = { type: 'tool_result', message: { parts: [{ functionResponse: { name: 'agent', id: 'check-1',
  response: { output: 'Reviewed', error: false } } }] } };

test('external CLI agent appears before the first answer and a late result updates the same card exactly once', async t => {
  const { save, messages, app, sessions } = await setup(t);
  const started = [user, call];
  const list = await save(started);
  const lead = list.find(s => s.origin === 'cli' && s.externalSessionId === 'external-1');
  assert.ok(lead, 'the tool call is already meaningful activity');
  const child = list.find(s => s.parentId === lead.id);
  assert.ok(child?.virtual && child.cliPending);
  assert.equal(child.status, 'idle');
  assert.equal(child.pid, null);
  const first = (await messages(lead.id)).find(m => m.kind === 'tool');
  assert.equal(first.tool.subSessionId, child.id);
  assert.equal((await messages(child.id))[0].text, 'Check the changes');
  const sameTime = { lastUpdated: new Date(lead.cliRecordAt).toISOString() };
  const final = [...started, answer, { type: 'assistant', content: 'Завершено' }];
  await save(final, sameTime);
  await save(final, sameTime);
  const ended = (await sessions()).filter(s => s.parentId === lead.id);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].id, child.id);
  assert.equal(ended[0].status, 'done');
  assert.ok(!ended[0].cliPending);
  assert.ok(ended[0].virtual && !ended[0].externalSessionId && !ended[0].pid && !ended[0].queued);
  const tools = (await messages(lead.id)).filter(m => m.kind === 'tool');
  assert.equal(tools.length, 1);
  assert.equal(tools[0].id, first.id);
  assert.equal(tools[0].tool.status, 'ok');
  assert.equal(tools[0].tool.output, 'Reviewed');
  assert.deepEqual((await messages(child.id)).map(m => m.text), ['Check the changes', 'Reviewed']);
  assert.ok((await app.api('POST', '/api/sessions/' + child.id + '/messages', { text: 'do not start' })).status >= 400);
});

test('recorded CLI calls are nested under their own task and never run a background watcher', async t => {
  const { save, messages } = await setup(t);
  const rows = [user, ...capture('subagent'), ...capture('subagent-background')];
  const list = await save(rows);
  const lead = list.find(s => s.externalSessionId === 'external-1');
  assert.ok(lead);
  const children = list.filter(s => s.parentId === lead.id);
  assert.equal(children.length, 2);
  const ready = children.find(s => s.status === 'done');
  const background = children.find(s => s.cliPending);
  assert.ok(ready && background && !background.pid && !background.background);
  assert.match(ready.title, /java-reviewer/);
  const parent = await messages(lead.id);
  assert.ok(parent.some(m => m.tool?.subSessionId === ready.id));
  assert.ok(!parent.some(m => m.tool?.name === 'grep_search' || m.text === 'Reviewing…'));
  const items = await messages(ready.id);
  assert.ok(items.some(m => m.tool?.name === 'grep_search' && m.tool.status === 'ok'));
  assert.ok(items.some(m => m.text === 'Reviewing…'));
  assert.ok(items.some(m => m.text === 'APPROVED, 0 findings'));
  assert.ok(items.every(m => m.imported));
});

test('repeated CLI sync skips unchanged transcripts after eviction and still imports new results', async t => {
  const { dir, repo, app, sessions, messages } = await setup(t);
  const write = (i, done) => fs.writeFileSync(path.join(dir, 'session-check-' + i + '.json'), JSON.stringify({
    sessionId: 'check-' + i, cwd: repo, lastUpdated: new Date().toISOString(), messages: [user, call, ...(done ? [answer] : [])],
  }));
  for (let i = 0; i < 21; i++) write(i, false);
  await app.api('POST', '/api/history/adopt');
  const lead = (await sessions()).find(s => s.externalSessionId === 'check-2');
  assert.ok(lead);
  const reads = [];
  const original = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (file, ...rest) => {
    if (typeof file === 'string' && path.dirname(file) === dir) reads.push(path.basename(file));
    return original(file, ...rest);
  });
  const result = await app.api('POST', '/api/history/adopt');
  assert.equal(result.body.refreshed, 0);
  assert.deepEqual(reads, []);
  write(2, true);
  await app.api('POST', '/api/history/adopt');
  assert.deepEqual(reads, ['session-check-2.json']);
  assert.equal((await messages(lead.id)).find(m => m.kind === 'tool').tool.output, 'Reviewed');
});

test('a provider call with a reused ID is paired with the right response, including in pages', () => {
  const record = parseHistoryFile('session-outside.json', JSON.stringify({ messages: [user, call, answer, call,
    { type: 'tool_result', message: { parts: [{ functionResponse: { id: 'check-1', response: { error: true, output: 'failed' } } }] } }] }));
  const rows = historyMessages(record, 'mock');
  assert.deepEqual(rows.filter(m => m.kind === 'tool').map(m => m.tool.status), ['ok', 'error']);
  assert.deepEqual(historyMessages(record, 'mock', { offset: 1, limit: 1 }).items[0], rows[1]);
});
