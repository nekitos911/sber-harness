import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('Home keeps unsent files outside chats and binds only the selected uploads to the first message', async t => {
  const root = tmpDir();
  const cwd = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: cwd });
  const state = async () => (await h.api('GET', '/api/state')).body.sessions;
  const draft = '/api/home-drafts/' + randomUUID();
  const upload = async (target, data) => {
    const res = await fetch(h.srv.url + target, {
      method: 'POST', headers: { 'x-harness-token': h.srv.token }, body: data,
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const clip = randomUUID();
  const pasted = 'large pasted line\n'.repeat(50);
  const preview = await upload(draft + '/attachments?clipboard=' + clip, pasted);
  assert.deepEqual(await upload(draft + '/attachments?clipboard=' + clip, pasted), preview);
  const file = { cwd: path.dirname(preview.path), path: path.basename(preview.path) };
  assert.equal((await h.api('GET', '/api/fs/file?' + new URLSearchParams(file))).body.content, pasted);
  assert.equal((await h.api('PUT', '/api/fs/file', { ...file, content: 'changed' })).status, 409);
  const doc = await upload(draft + '/attachments?name=terms.pdf', 'sample document');
  const removed = await upload(draft + '/attachments?name=removed.txt', 'draft only');
  const image = await upload(draft + '/attachments?name=screen.png', 'image');
  const foreign = await upload('/api/home-drafts/' + randomUUID() + '/attachments?name=other.txt', 'another draft');
  const requestId = randomUUID();
  const body = { agent: 'mock', workspaceId: ws.id, cwd, requestId, paths: [image.path, doc.path], approvalMode: 'auto' };
  const prepare = args => h.api('POST', draft + '/prepare', { ...body, ...args });
  assert.equal((await prepare({ paths: [foreign.path] })).status, 409);
  assert.equal((await prepare({ paths: [path.join(cwd, 'README.md')] })).status, 409);
  assert.deepEqual(await state(), []);
  const [a, b] = await Promise.all([prepare(), prepare()]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(a.body, b.body);
  const { sessionId, paths } = a.body;
  assert.equal((await state()).length, 1);
  assert.equal((await prepare({ paths: [removed.path] })).status, 409);
  assert.deepEqual(paths.map(file => fs.readFileSync(file, 'utf8')), ['image', 'sample document']);
  assert.ok(paths.every(file => path.dirname(file) === path.join(h.dataDir, 'runs', sessionId, 'attachments')));
  assert.equal(fs.existsSync(path.join(path.dirname(paths[0]), path.basename(removed.path))), false);
  const saved = await upload('/api/sessions/' + sessionId + '/attachments?clipboard=' + clip, pasted);
  assert.deepEqual(saved, { sha: preview.sha });
  const text = '[Изображение №1] [Файл №2] [[harness-paste:' + sessionId + ':' + clip + ':' + saved.sha +
    ']]\n\nВложения:\n1. ' + paths[0] + '\n2. ' + paths[1];
  const send = () => h.api('POST', '/api/sessions/' + sessionId + '/messages', { text, clientMessageId: requestId, manualSend: true });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  const messages = await waitFor(async () => {
    const events = (await h.api('GET', '/api/sessions/' + sessionId + '/messages')).body;
    return events.some(m => m.kind === 'assistant') && events;
  }, { what: 'mock agent received the initial prompt' });
  assert.equal(messages.filter(m => m.kind === 'user').length, 1);
  const user = messages.find(m => m.kind === 'user');
  assert.match(user.displayText ?? user.text, /harness-paste/);
  assert.ok(!(user.displayText ?? user.text).includes(removed.path));
  assert.equal((await prepare()).body.sessionId, sessionId);
});
