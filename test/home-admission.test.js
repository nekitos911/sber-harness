import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('one Home submission in a project survives concurrent retry, lost response and restart', async t => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const other = makeRepo(path.join(temp, 'elsewhere'));
  const cfg = { workspaces: { repos: [repo, other] }, agents: { mock: { spawnGapMs: 0 } } };
  const h = await startTestServer(cfg);
  let reopened;
  t.after(async () => { await reopened?.close(); await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const [a, b] = (await state()).workspaces.filter(w => w.isGit);
  const body = { input: 'Почему запись существует?', requestId: 'home-dispatch-01', workspaceId: a.id, agent: 'mock' };
  const send = patch => h.api('POST', '/api/handoff', { ...body, ...patch });
  assert.equal((await send({ dryRun: true })).status, 200);
  assert.equal((await state()).sessions.length, 0);
  const sent = await Promise.all([send(), send(), send()]);
  assert.ok(sent.every(r => r.status === 200));
  const id = sent[0].body.session.id;
  assert.ok(sent.every(r => r.body.session.id === id));
  assert.equal((await send()).body.session.id, id);
  for (const patch of [{ input: 'Что-то другое' }, { notes: 'уточнение' }, { workspaceId: b.id }, { model: 'new' }]) {
    assert.equal((await send(patch)).status, 409);
  }
  await waitFor(async () => (await state()).sessions.some(s => s.id === id && s.turnCount === 1 && s.status === 'idle' && !s.turnClosing));
  assert.equal((await state()).sessions.length, 1);
  const messages = (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  assert.equal(messages.filter(m => m.kind === 'user' && m.from === 'user').length, 1);
  await h.srv.close();
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile,
    configOverrides: { ...cfg, mcpServersFrom: null, history: { adopt: false }, defaultAgent: 'mock' } });
  const retry = requestId => fetch(reopened.url + '/api/handoff', { method: 'POST',
    headers: { 'x-harness-token': reopened.token, 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, requestId }) }).then(r => r.json());
  assert.equal((await retry(body.requestId)).session.id, id);
  assert.notEqual((await retry('home-dispatch-02')).session.id, id);
});

test('Home keeps one direct SDD launch per request ID', async t => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  fs.mkdirSync(path.join(repo, 'docs'));
  const h = await startTestServer({ workspaces: { repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const workspaceId = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.isGit).id;
  const body = { input: 'Подготовь обычный Markdown в docs/design.md', requestId: 'home-doc-01', workspaceId, agent: 'mock' };
  const [first, second] = await Promise.all([1, 2].map(() => h.api('POST', '/api/handoff', body)));
  assert.equal(first.status, 200, first.body.error);
  assert.equal(second.status, 200, second.body.error);
  assert.equal(first.body.session.id, second.body.session.id);
  assert.equal((await h.api('POST', '/api/handoff', body)).body.session.id, first.body.session.id);
});
