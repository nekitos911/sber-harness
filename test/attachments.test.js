// A file attached in the composer («+», the system dialog) or a pasted screenshot is saved in the chat's own folder and
// readable by the CLI on the turn that mentions it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, makeRepo, tmpDir, rmrf, waitFor } from './helpers.js';

const root = tmpDir();
after(() => rmrf(root));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('paste a screenshot: saved for the chat, its folder joins the turn that mentions it, shown as a thumbnail', async () => {
  const repo = makeRepo(path.join(root, 'репо'));
  const argvFile = path.join(root, 'argv.ndjson');
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  const h = await startTestServer();
  try {
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: 'привет' })).body;
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((x) => x.id === s.id).status === 'idle', { what: 'idle' });
    const upload = (type, body, name = 'image.png') => fetch(`${h.srv.url}/api/sessions/${s.id}/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': type }, body });

    const r = await upload('image/png', PNG);
    assert.equal(r.status, 200);
    const { path: shot } = await r.json();
    assert.ok(path.isAbsolute(shot) && shot.endsWith('-image.png') && fs.readFileSync(shot).equals(PNG));
    assert.ok(!shot.startsWith(repo), 'not inside the repository');
    // any file from the «+» dialog, under its own name; a name never climbs out of the chat's folder
    const log = await (await upload('', 'строка лога', 'log.txt')).json();
    assert.ok(log.path.endsWith('-log.txt') && fs.readFileSync(log.path, 'utf8') === 'строка лога');
    for (const climb of ['../../evil:1.txt', '..\\..\\evil:1.txt']) {
      const evil = await (await upload('text/plain', 'x', climb)).json();
      assert.equal(path.dirname(evil.path), path.dirname(shot), `stays in the attachments folder: ${climb}`);
      assert.ok(path.basename(evil.path).endsWith('evil_1.txt'), path.basename(evil.path));
    }
    assert.equal((await fetch(`${h.srv.url}/api/sessions/${s.id}/attachments`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).status, 401);
    assert.equal((await upload('image/png', PNG.subarray(0, 0))).status, 400);

    await h.api('POST', `/api/sessions/${s.id}/messages`, { text: `что на скриншоте? ${shot}` });
    const run = await waitFor(() => fs.existsSync(argvFile) && fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.env.HARNESS_SESSION_ID === s.id)[1], { what: 'second run' });
    const dirs = run.argv.flatMap((a, i) => (a === '--include-directories' ? [run.argv[i + 1]] : []));
    assert.ok(dirs.includes(path.dirname(shot)), `the attachments folder is readable: ${dirs}`);

    const raw = await fetch(`${h.srv.url}/api/fs/raw?cwd=${encodeURIComponent(repo)}&path=${encodeURIComponent(shot)}&token=${h.srv.token}`);
    assert.equal(raw.status, 200, 'its thumbnail is served');
  } finally {
    delete process.env.MOCK_AGENT_ARGV_FILE;
    await h.close();
  }
});

test('an expanded /full-task gets the harness rules BEFORE its own text: appended after 200+ lines, they became the last thing the agent read', async () => {
  const tree = path.join(root, 'дерево-команда');
  const repo = makeRepo(path.join(tree, 'demo-project'));
  const cmd = path.join(repo, '.gigacode', 'commands', 'full-task.md'); // the project's own, `<cwd>/.gigacode` under a worktree root
  fs.mkdirSync(path.dirname(cmd), { recursive: true });
  const body = ['# Команда', '## 0. Перед началом', 'Задача:', '{{args}}', ...Array.from({ length: 200 }, (_, i) => `строка ${i + 1}`), 'конец команды'].join('\n');
  fs.writeFileSync(cmd, body);
  const argvFile = path.join(root, 'argv-команда.ndjson');
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  const h = await startTestServer({ workspaces: { root: tree } });
  try {
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '/full-task TASK-1' })).body;
    const run = await waitFor(() => fs.existsSync(argvFile) && fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.env.HARNESS_SESSION_ID === s.id), { what: 'first run' });
    const prompt = run.argv[run.argv.indexOf('-p') + 1];
    assert.ok(prompt.startsWith('[harness] '), `the rules come first: ${prompt.slice(0, 80)}`);
    assert.ok(prompt.includes('Задача:\nTASK-1'), 'the command ran, the task lands at its own «Задача:» line');
    assert.ok(prompt.lastIndexOf('[harness] Ты работаешь внутри harness') < prompt.indexOf('# Команда'), 'never the harness steps after the command text');
  } finally {
    delete process.env.MOCK_AGENT_ARGV_FILE;
    await h.close();
  }
});

