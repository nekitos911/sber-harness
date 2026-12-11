// CLI session history: chats the agent CLI recorded itself are listed for a folder (by projectHash = sha256 of the path),
// shown read-only and continued as a harness chat that resumes the same CLI session.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { globDirs, parseHistoryFile, createHistory } from '../server/history.js';
import { startTestServer, makeRepo, tmpDir, rmrf, waitFor } from './helpers.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'history', 'HASH', 'chats');
const root = tmpDir();
const repo = path.join(root, 'лимиты');
const store = path.join(root, '.gigacode', 'tmp');
const argvFile = path.join(root, 'argv.ndjson');
const ID = '3f2a9c1e-7b4d-4e2a-9a51-0c6d2e8b1f00';
let h;

before(async () => {
  makeRepo(repo);
  // the fixture under <tmp>/<sha256(repo)>/chats, as the CLI would record it for this project
  const hash = createHash('sha256').update(path.resolve(repo)).digest('hex');
  const chats = path.join(store, hash, 'chats');
  fs.mkdirSync(chats, { recursive: true });
  for (const f of fs.readdirSync(FIX)) fs.writeFileSync(path.join(chats, f), fs.readFileSync(path.join(FIX, f), 'utf8').replace(/"HASH"/g, `"${hash}"`));
  fs.writeFileSync(path.join(chats, 'session-broken.json'), '{"something": "else"}');
  const other = path.join(store, 'f'.repeat(64), 'chats');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'session-other.jsonl'), `${JSON.stringify({ sessionId: 'other-1', type: 'user', content: 'чужой проект' })}\n`);
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  h = await startTestServer({ agents: { gigacode: { enabled: false }, mock: { history: { dirs: [path.join(store, '*', 'chats')], command: null } } } });
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await h.close();
  rmrf(root);
});

test('reader: glob with * in a folder segment, JSON record, JSONL lines, unknown shape as raw', () => {
  assert.equal(globDirs(path.join(store, '*', 'chats')).length, 2);
  const jsonl = parseHistoryFile('x/abc/chats/s.jsonl', '{"sessionId":"s1","type":"user","content":"привет"}\n{"type":"gemini","content":"ответ"}\n');
  assert.deepEqual([jsonl.id, jsonl.messages.length], ['s1', 2]);
  const raw = parseHistoryFile('x/abc/chats/odd.json', 'not json at all {');
  assert.deepEqual([raw.raw, raw.id, raw.projectHash], [true, 'odd', 'abc']);
});

test('GET /api/history lists this folder\'s CLI sessions (projectHash = sha256 of the path), not other projects\'', async () => {
  const list = (await h.api('GET', `/api/history?cwd=${encodeURIComponent(repo)}`)).body;
  const rec = list.find((x) => x.id === ID);
  assert.deepEqual([rec.agent, rec.messages, rec.model, rec.linkedSessionId], ['mock', 3, 'Qwen3.8-Flash-Next', null]);
  assert.equal(rec.title, 'Почини расчёт лимитов в LimitService: N+1 запрос к справочнику');
  assert.equal(rec.updatedAt, Date.parse('2026-11-17T09:14:41.877Z'));
  assert.ok(list.some((x) => x.raw && x.id === 'session-broken'), 'an unknown shape is listed raw');
  assert.ok(!list.some((x) => x.id === 'other-1'));
});

test('messages map to transcript shapes: user, thought, assistant, tool (CLI info events skipped)', async () => {
  const msgs = (await h.api('GET', `/api/history/mock/${ID}/messages`)).body;
  assert.deepEqual(msgs.map((m) => m.kind), ['user', 'thought', 'assistant', 'tool']);
  assert.equal(msgs[1].text, 'Где цикл: calculate() вызывает dictionary.get() для каждой строки');
  assert.deepEqual([msgs[3].tool.name, msgs[3].tool.input, msgs[3].tool.output, msgs[3].tool.status], ['ReadFile', { absolute_path: 'src/main/java/demo/limits/LimitService.java' }, 'class LimitService { ... }', 'ok']);
  const raw = (await h.api('GET', '/api/history/mock/session-broken/messages')).body;
  assert.match(raw[0].text, /^Нераспознанный формат истории/);
  assert.equal((await h.api('GET', '/api/history/mock/nope/messages')).status, 404);
});

test('import is single-flight, queues input and forks without using the imported provider ID', async () => {
  const route = `/api/history/mock/${ID}/continue`;
  const [first, second] = await Promise.all([h.api('POST', route, { cwd: repo }), h.api('POST', route, { cwd: repo })]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.body.id, first.body.id);
  const s = first.body;
  assert.deepEqual([s.externalSessionId, s.cwd, s.agent], [ID, repo, 'mock']);
  const past = (await h.api('GET', `/api/sessions/${s.id}/messages`)).body;
  assert.ok(past.length >= 4 && past.every((m) => m.imported));
  assert.equal((await h.api('POST', `/api/history/mock/${ID}/continue`, { cwd: repo })).body.id, s.id, 'the linked chat is reused');
  assert.equal((await h.api('GET', `/api/history?cwd=${encodeURIComponent(repo)}`)).body.find((x) => x.id === ID).linkedSessionId, s.id);

  assert.equal((await h.api('POST', route, { cwd: root })).status, 409);
  const chat = '/api/sessions/' + s.id;
  const request = { text: 'продолжай', clientMessageId: 'external-session-queued' };
  const deliveries = await Promise.all([h.api('POST', chat + '/messages', request), h.api('POST', chat + '/messages', request)]);
  assert.equal(deliveries[0].body.wait, 'cli_ownership');
  assert.equal(deliveries[0].body.receipt.id, deliveries[1].body.receipt.id);
  assert.equal((await h.api('POST', chat + '/queue/send')).status, 409);
  assert.equal((await h.api('POST', chat + '/messages', { text: 'force', force: true })).status, 409);
  const fork = await h.api('POST', chat + '/continue-in-new-chat', { branch: true });
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
  assert.equal(fork.body.externalSessionId, null);
  await h.api('POST', `/api/sessions/${fork.body.id}/messages`, { text: 'Начни отдельную работу' });
  const run = await waitFor(() => fs.existsSync(argvFile) && fs.readFileSync(argvFile, 'utf8').trim().split('\n')
    .map(JSON.parse).find((row) => row.env.HARNESS_SESSION_ID === fork.body.id));
  assert.ok(!run.argv.includes('--resume'));
  const original = (await h.api('GET', '/api/state')).body.sessions.find((row) => row.id === s.id);
  assert.deepEqual(original.queue.map((item) => item.text), ['продолжай']);
  assert.equal(original.externalSessionId, ID);
});

test('listing reads only this project\'s chats folders (others: an mtime-cached index), asynchronously', async () => {
  const history = createHistory({ agents: { mock: { history: { dirs: [path.join(store, '*', 'chats')] } } } });
  const reads = [];
  const orig = fs.promises.readFile;
  fs.promises.readFile = (file, ...rest) => { reads.push(path.basename(String(file))); return orig(file, ...rest); };
  try {
    const first = await history.list([path.resolve(repo)], () => null);
    assert.ok(first.some((x) => x.id === ID));
    reads.length = 0;
    // another project's chat changes (its folder mtime does not): not read again for this project
    const other = path.join(store, 'f'.repeat(64), 'chats', 'session-other.jsonl');
    fs.writeFileSync(other, `${JSON.stringify({ sessionId: 'other-1', type: 'user', content: 'чужой проект, ещё' })}\n`);
    fs.utimesSync(other, new Date(), new Date(Date.now() + 5000));
    await history.list([path.resolve(repo)], () => null);
    assert.ok(!reads.includes('session-other.jsonl'), reads.join(', '));
  } finally {
    fs.promises.readFile = orig;
  }
});

test('lookup respects configured folder order and stops after the first matching record', async () => {
  const dirs = ['first', 'second'].map(name => path.join(root, name));
  for (const dir of dirs) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ sessionId: 'duplicate', cwd: dir, messages: [] }));
  }
  const history = createHistory({ agents: { mock: { history: { dirs } } } });
  const readFile = fs.promises.readFile;
  const reads = [];
  fs.promises.readFile = (file, ...args) => { reads.push(path.dirname(file)); return readFile(file, ...args); };
  try {
    assert.equal(path.dirname((await history.get('mock', 'duplicate')).file), dirs[0]);
    assert.deepEqual(reads, [dirs[0]]);
    await history.list([dirs[1]], () => null); // explicit cwd in a non-hash folder
    assert.equal(path.dirname((await history.get('mock', 'duplicate', dirs[1])).file), dirs[1]);
    assert.equal(path.dirname((await history.get('mock', 'duplicate', root)).file), dirs[0], 'unknown hint falls back');
    fs.unlinkSync(path.join(dirs[0], 'record.json'));
    assert.equal(path.dirname((await history.get('mock', 'duplicate')).file), dirs[1]);
  } finally { fs.promises.readFile = readFile; }
});

test('CLI history masks credentials in the preview, title and persisted copy while retaining code and the source file', async () => {
  const marker = 'fixture-credential-only';
  const header = 'Authorization: Bearer ' + marker;
  const args = { headers: { Authorization: 'Bearer ' + marker }, rows: [{ apiKey: marker, tokenCount: 19 }], passwordless: true };
  const id = 'redaction-fixture';
  const dir = path.join(store, createHash('sha256').update(repo).digest('hex'), 'chats');
  const file = path.join(dir, id + '.json');
  const raw = JSON.stringify({ sessionId: id, cwd: repo, messages: [
    { type: 'user', content: header },
    { type: 'assistant', content: header, thoughts: [header], toolCalls: [{ id: 'legacy', name: 'tokenCount', args, result: { password: marker, count: 7 } }] },
    { type: 'assistant', message: { parts: [{ functionCall: { id: 'modern', name: 'read', args } }] } },
    { type: 'tool_result', message: { parts: [{ functionResponse: { id: 'modern', response: { output: header } } }] } },
  ] });
  fs.writeFileSync(file, raw);
  const list = (await h.api('GET', '/api/history?cwd=' + encodeURIComponent(repo))).body;
  assert.match(list.find(row => row.id === id).title, /скрыто/);
  const route = '/api/history/mock/' + id;
  const preview = (await h.api('GET', route + '/messages')).body;
  assert.equal(list.find(row => row.id === id).title, preview[0].text);
  assert.ok(!JSON.stringify(preview).includes(marker));
  assert.deepEqual(preview.map(m => m.kind), ['user', 'thought', 'assistant', 'tool', 'tool']);
  const calls = preview.filter(m => m.tool).map(m => m.tool);
  for (const call of calls) {
    assert.deepEqual(call.input, { headers: { Authorization: '[скрыто]' }, rows: [{ apiKey: '[скрыто]', tokenCount: 19 }], passwordless: true });
    assert.equal(call.status, 'ok');
  }
  assert.equal(calls[0].name, 'tokenCount');
  assert.deepEqual(JSON.parse(calls[0].output), { password: '[скрыто]', count: 7 });
  assert.match(calls[1].output, /скрыто/);
  const imported = await h.api('POST', route + '/continue', { cwd: repo });
  assert.equal(imported.status, 200);
  assert.equal(imported.body.externalSessionId, id);
  assert.equal(imported.body.title, preview[0].text);
  const transcript = (await h.api('GET', '/api/sessions/' + imported.body.id + '/messages')).body;
  assert.deepEqual(transcript.map(m => m.text), preview.map(m => m.text));
  for (const name of ['db.json', 'transcripts/' + imported.body.id + '.json']) {
    assert.ok(!fs.readFileSync(path.join(h.dataDir, name), 'utf8').includes(marker), name);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), raw);

  fs.writeFileSync(path.join(dir, 'raw-redaction.json'), 'Unrecognized recording\n' + header);
  const unrecognized = await h.api('GET', '/api/history/mock/raw-redaction/messages');
  assert.match(unrecognized.body[0].text, /скрыто/);
  assert.ok(!unrecognized.body[0].text.includes(marker));
});
