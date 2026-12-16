// CLI chats are ordinary chats: records of the agent CLI become harness chats (origin cli), continued with --resume,
// never re-adopted once archived; helper runs, runtime files and harness-owned records are not adopted. GigaCode writes
// no cwd into a record (the folder comes on the first user message, the path name is its sha256), Gemini names it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { startTestServer, tmpDir, rmrf, makeRepo, waitFor } from './helpers.js';
import { cliTitle, isServiceChat } from '../server/adopt.js';

const root = tmpDir();
const repo = path.join(root, 'репо');
const store = path.join(root, '.gigacode', 'tmp');
const other = path.join(root, 'чужой');
const argvFile = path.join(root, 'argv.ndjson');
const sha = (p) => createHash('sha256').update(p).digest('hex');
const chats = path.join(store, sha(path.resolve(repo)), 'chats');
const acpChats = path.join(root, 'acp-history', sha(path.resolve(repo)), 'chats');
const configOverrides = { history: { adopt: true }, agents: {
  mock: { modelsDiscovery: null, history: { dirs: [path.join(store, '*', 'chats')] } },
  acpfixture: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')],
    env: { MOCK_AGENT_STATE_DIR: path.join(root, 'acp-state'), MOCK_AGENT_ARGV_FILE: argvFile },
    history: { dirs: [path.join(root, 'acp-history', '*', 'chats')] } },
} };
let h;
let restarted;
let ws;
const homeBefore = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };

const at = (min) => new Date(Date.now() - min * 60000).toISOString();
const record = (file, sessionId, messages, extra = {}) => {
  const p = path.join(chats, file);
  // <hash>/chats/<file>: the chats folder is named by the folder's sha256 (the record itself may not repeat it)
  fs.writeFileSync(p, JSON.stringify({ sessionId, projectHash: path.basename(path.dirname(path.dirname(p))), startTime: at(60), lastUpdated: at(5), ...extra, messages }));
  return p;
};
// GigaCode: the folder is the first line of the user message, the path name is its sha256
const gigacode = (content, min = 30) => ({ id: `u${Math.random()}`, timestamp: at(min), type: 'user', content: `${repo}\n${content}` });
const answer = (content, min = 29) => ({ id: `g${Math.random()}`, timestamp: at(min), type: 'gemini', content });

before(async () => {
  makeRepo(repo);
  fs.mkdirSync(other, { recursive: true });
  fs.mkdirSync(chats, { recursive: true });
  fs.mkdirSync(acpChats, { recursive: true });
  // the home folder is emptied for this run: the real CLI records of this machine are not part of the test
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  const home = path.join(root, 'дом ');
  fs.mkdirSync(home);
  for (const key of Object.keys(homeBefore)) process.env[key] = home;
  h = await startTestServer(configOverrides);
  const registered = await h.api('POST', '/api/workspaces', { path: repo });
  assert.equal(registered.status, 200);
  ws = registered.body;
  assert.ok(ws.id);
  // The default request joins any startup pass. Keep the fixture records hidden until it finishes.
  assert.deepEqual(await h.api('POST', '/api/history/adopt'), { status: 200, body: { adopted: 0, refreshed: 0 } });
  record('session-cli.json', 'cli-chat-1', [gigacode('Сделай отчёт по лимитам\nподробности'), answer('Готово')]);
  record('session-rt.runtime.json', 'rt-1', [gigacode('состояние')]);
  record('session-owned.json', 'owned-1', [gigacode('чат из harness'), answer('ок')]);
  record('session-models.json', 'helper-1', [gigacode('/models'), answer('| ID |')]);
  record('session-clear.json', 'slash-1', [gigacode('/clear')]);
  // a real CLI chat started just now: an earlier one is not refreshed into it before its own adoption
  record('session-cli.json', 'cli-chat-1', [gigacode('Сделай отчёт по лимитам\nподробности', 25), answer('Готово', 24)], { lastUpdated: at(25) });
  // a record whose named folder hashes to another path name: its folder is taken for what it says
  fs.mkdirSync(path.join(store, 'foreign', 'chats'), { recursive: true });
  fs.writeFileSync(path.join(store, 'foreign', 'chats', 'session-elsewhere.json'),
    JSON.stringify({ sessionId: 'elsewhere-1', startTime: at(60), lastUpdated: at(4), messages: [gigacode('чужой проект', 20)] }));
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await restarted?.close();
  await h?.close();
  for (const [key, value] of Object.entries(homeBefore)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmrf(root);
});

const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
const messages = async (id) => (await h.api('GET', `/api/sessions/${id}/messages`)).body;

test('title and service filters', () => {
  assert.equal(cliTitle('Ты работаешь внутри harness. Субагентов…\n\n/full-task PROJ-1 поправь\nещё'), 'full-task PROJ-1 поправь');
  // a helper the harness ran is not a CLI chat of the person (seen over ACP: two «Субагенты не з…» rows)
  assert.equal(isServiceChat(['Субагенты не запускают своих субагентов: выполни это сам.\n\n[harness] Ты — субагент (сессия s_1), запущенный X.\n\n## Задание\nпрочитай']), true);
  assert.equal(isServiceChat(['[harness] You are a WORKER session in a local multi-agent harness.\nTask: T-1']), true);
  assert.equal(isServiceChat(['Ты работаешь внутри harness. Субагентов…\n\nсделай X'], 1), false, 'a top-level chat of the harness may come back');
  assert.deepEqual([isServiceChat(['/models'], 1), isServiceChat(['/compress'], 1), isServiceChat(['HARNESS_GENERATE_MESSAGE\n…'], 1), isServiceChat(['/clear'], 0), isServiceChat(['/clear', 'дальше'], 1), isServiceChat(['привет'], 1)],
    [true, true, true, true, false, false]);
  assert.equal(isServiceChat(['привет'], 0), true, 'one message and nothing back a person would read: a probe');
});

test('only the real CLI chat is adopted: titled, grouped, transcript from the record (refreshed before a harness turn)', async () => {
  // a harness chat owns it: the record it continues is the chat's own, never adopted as a second one
  const continued = await h.api('POST', '/api/history/mock/owned-1/continue', { cwd: repo });
  assert.equal(continued.status, 200);
  assert.equal(continued.body.externalSessionId, 'owned-1');
  const { status, body: r } = await h.api('POST', '/api/history/adopt');
  assert.equal(status, 200);
  assert.ok(r.adopted <= 1, JSON.stringify(r));
  // the helper runs and the one-command probes wait for `refreshed`; the one real CLI chat and the continued one are here
  const cli = (await sessions()).filter((s) => s.origin === 'cli');
  // the records really written under the home folder (the agent's own configured folders) are not part of the test
  assert.deepEqual(cli.filter((x) => x.cwd === path.resolve(repo)).map((x) => x.externalSessionId).sort(), ['cli-chat-1', 'owned-1']);
  const s = cli.find((x) => x.externalSessionId === 'cli-chat-1');
  // the folder came from the record; the title is the first meaningful line, the folder line left out
  assert.deepEqual([s.externalSessionId, s.title, path.resolve(s.cwd), s.status, s.agent], ['cli-chat-1', 'Сделай отчёт по лимитам', path.resolve(repo), 'idle', 'mock']);
  // grouped by the repository, like the chat opened from a record (see `continuing in the UI` for the place itself)
  assert.equal(s.workspaceId, ws.id);
  const owned = cli.find((x) => x.externalSessionId === 'owned-1');
  assert.equal(owned.workspaceId, ws.id);
  assert.equal(owned.id, continued.body.id);
  assert.deepEqual((await messages(s.id)).map((m) => m.kind), ['user', 'assistant']);
  assert.ok(Math.abs(s.createdAt - (Date.now() - 60 * 60000)) < 30000, 'created when the CLI chat started (sidebar order), not when adopted');
  assert.equal((await h.api('POST', '/api/history/adopt')).body.adopted, 0, 'once');

  // the user went on in the CLI before touching it in the UI
  record('session-cli.json', 'cli-chat-1', [gigacode('Сделай отчёт по лимитам'), answer('Готово'), gigacode('и ещё раздел', 3), answer('добавил', 2)]);
  assert.equal((await h.api('POST', '/api/history/adopt')).body.refreshed, 1);
  assert.deepEqual((await messages(s.id)).map((m) => m.text), [(await messages(s.id))[0].text, 'Готово', 'и ещё раздел', 'добавил']);
});

test('a record naming another folder is not taken for this project', async () => {
  const r = await h.api('POST', '/api/history/adopt');
  assert.ok((await sessions()).every((s) => s.externalSessionId !== 'elsewhere-1'), JSON.stringify(r.body));
});

test('reset and forced deletion cannot take ownership of an imported CLI session', async () => {
  const s = (await sessions()).find((x) => x.externalSessionId === 'cli-chat-1');
  assert.ok(s, 'the adopted CLI chat');
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/restart`)).status, 409);
  assert.equal((await h.api('DELETE', `/api/sessions/${s.id}?force=1`)).status, 409);
  assert.equal((await h.api('POST', '/api/history/adopt')).body.adopted, 0);
  assert.deepEqual((await sessions()).filter((x) => x.externalSessionId === 'cli-chat-1').map(({ id }) => id), [s.id]);
});

test('the ordinary adoption window skips an old recording and zero explicitly includes it', async () => {
  const id = 'old-archive-session';
  record('old-archive.json', id, [gigacode('Работа из архива'), answer('Готово')], { lastUpdated: '2020-01-01T10:00:00Z' });
  assert.equal((await h.api('POST', '/api/history/adopt', { adoptDays: 14 })).status, 200);
  assert.ok(!(await sessions()).some(s => s.externalSessionId === id));
  assert.equal((await h.api('POST', '/api/history/adopt', { adoptDays: 0 })).status, 200);
  const old = (await sessions()).find(s => s.externalSessionId === id);
  assert.ok(old);
  assert.deepEqual((await messages(old.id)).map(m => m.kind), ['user', 'assistant']);
});

test('a live fixture CLI stays untouched even when its recording timestamp is old', async t => {
  const nativeId = 'cli-live-1';
  const file = path.join(chats, 'session-live.json');
  const doc = { sessionId: nativeId, cwd: repo, lastUpdated: at(10), messages: [gigacode('Живой чат в терминале', 11), answer('работаю', 10)] };
  const peer = spawn(process.execPath, ['-e',
    "require('node:fs').writeFileSync(process.argv[1], process.argv[2]); process.stdout.write('ready'); setInterval(() => {}, 1000);",
    file, JSON.stringify(doc)], { cwd: repo, windowsHide: true });
  const ended = once(peer, 'exit');
  t.after(async () => { peer.kill(); await ended; });
  await once(peer.stdout, 'data');
  await h.api('POST', '/api/history/adopt');
  const s = (await sessions()).find((x) => x.externalSessionId === 'cli-live-1');
  assert.ok(s);
  const route = '/api/sessions/' + s.id;
  assert.equal((await h.api('POST', route + '/stop')).status, 409);
  assert.equal((await h.api('POST', route + '/messages', { text: 'перехват', force: true })).status, 409);
  assert.equal((await h.api('POST', route + '/messages', { text: 'очередь', clientMessageId: 'live-cli-queue' })).body.receipt.state, 'queued');
  assert.doesNotThrow(() => process.kill(peer.pid, 0));
  assert.equal((await sessions()).find(row => row.id === s.id).turnCount, 0);
});

test('release waits for the owned ACP process and restores CLI history without replaying the queue', async () => {
  const created = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpfixture', cwd: repo, prompt: '#slow' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { id } = created.body;
  const route = '/api/sessions/' + id;
  assert.equal((await h.api('POST', route + '/release-to-cli')).status, 409);
  const running = await waitFor(async () => (await sessions()).find(row => row.id === id && row.externalSessionId && row.warm));
  await waitFor(async () => (await sessions()).find(row => row.id === id && row.status === 'idle' && !row.turnClosing));
  const nativeSessionId = running.externalSessionId;
  const provider = fs.readFileSync(argvFile, 'utf8').trim().split('\n').map(JSON.parse).find(row => row.env.HARNESS_SESSION_ID === id);
  assert.ok(provider.pid);
  const document = { sessionId: nativeSessionId, cwd: repo, lastUpdated: new Date().toISOString(), messages: [gigacode('#slow'), answer('Harness output')] };
  const file = path.join(acpChats, 'handoff.json');
  fs.writeFileSync(file, JSON.stringify(document));
  const released = await h.api('POST', route + '/release-to-cli');
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.deepEqual(released.body.resumeArgs, ['--resume', nativeSessionId]);
  assert.throws(() => process.kill(provider.pid, 0), { code: 'ESRCH' });
  assert.equal((await h.api('POST', route + '/messages', { text: 'сохранить в очереди', clientMessageId: 'released-cli-queued' })).body.receipt.state, 'queued');
  assert.equal((await h.api('POST', route + '/release-to-cli')).body.queued, 1);
  document.messages.push(gigacode('/models'), answer('service output'), gigacode('CLI follow-up'), answer('CLI response'));
  document.lastUpdated = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(file, JSON.stringify(document));
  await h.srv.close();
  const old = h;
  restarted = await startServer({ port: 0, dataDir: old.dataDir, configFile: old.configFile,
    configOverrides: { ...configOverrides, defaultAgent: 'mock', mcpServersFrom: null, recovery: { autoResume: true } } });
  h.api = async (method, tail, body) => {
    const response = await fetch(restarted.url + tail, { method, headers: { 'x-harness-token': restarted.token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  await h.api('POST', '/api/history/adopt');
  await h.api('POST', '/api/history/adopt');
  const restored = await messages(id);
  assert.equal(restored.filter(row => row.text === 'CLI follow-up').length, 1);
  assert.ok(!restored.some(row => row.text === 'service output' || row.text === 'Harness output'));
  assert.equal((await h.api('GET', route + '/delivery/released-cli-queued')).body.receipt.state, 'queued');
  assert.equal((await sessions()).find(row => row.id === id).externalSessionId, nativeSessionId);
  assert.equal(fs.readFileSync(argvFile, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.env.HARNESS_SESSION_ID === id).length, 1);
});
