import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function fixture(t) {
  const temp = tmpDir('conversation-owner-');
  const projects = path.join(temp, 'projects');
  const repo = makeRepo(path.join(projects, 'alpha'));
  const h = await startTestServer({ workspaces: { root: projects, repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const root = workspaces.find(w => w.kind === 'root');
  const project = workspaces.find(w => w.name === 'alpha');
  const create = async (prompt, where = root) => {
    const res = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: where.path, workspaceId: where.id,
      ...(prompt && { prompt, ...(where === root ? { workspaceIds: [project.id] } : {}) }) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    if (prompt) await waitFor(async () => (await state()).sessions.some(s => s.id === res.body.id && s.turnCount && s.status === 'idle' && !s.turnClosing));
    return res.body;
  };
  return { h, state, root, project, create };
}

for (const opened of [false, true]) {
  test('a typed continuation keeps the ' + (opened ? 'existing' : 'new') + ' root chat as owner, even for an exact prior run', async t => {
    const { h, state, create } = await fixture(t);
    const previous = await create('Сверь кеш каталога и товарные коды.');
    const current = await create(opened ? 'Проверь формат отчёта' : null);
    const before = await state();
    const text = 'Продолжи ' + previous.workRoute.id + '\n\nПроверь формат.';
    const body = { text, clientMessageId: 'owner-stays-' + opened, manualSend: true, deliveryMode: 'steer' };
    const base = '/api/sessions/' + current.id;
    const sent = await h.api('POST', base + '/messages', body);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sessionId ?? current.id, current.id);
    assert.ok(sent.body.receipt?.id);
    const replay = await h.api('POST', base + '/messages', body);
    assert.equal(replay.body.receipt?.id, sent.body.receipt.id);
    const got = await h.api('GET', base + '/delivery/' + body.clientMessageId);
    assert.equal(got.body.receipt?.id, sent.body.receipt.id);
    const rows = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body
      .filter(m => m.clientMessageId === body.clientMessageId);
    await waitFor(async () => (await rows(current.id)).length === 1);
    assert.equal((await rows(current.id))[0].text, text);
    assert.equal((await rows(previous.id)).length, 0);
    const after = await state();
    assert.equal(after.sessions.length, before.sessions.length);
    assert.equal(after.tasks.length, before.tasks.length);
    assert.equal(after.sessions.find(s => s.id === previous.id).turnCount, before.sessions.find(s => s.id === previous.id).turnCount);
    assert.equal(after.sessions.find(s => s.id === current.id).continuedTo, undefined);
    assert.equal((await h.api('POST', base + '/messages', { ...body, text: text + '!' })).status, 409);
  });
}

test('existing pull request descriptions do not open a task or transfer from the composer', async t => {
  const { h, state, create, project } = await fixture(t);
  const draft = await create(null, project);
  const before = await state();
  const text = 'Проверь оба открытых PR 4 и 8. Если нужно, исправь в этих же ветках. Перед отправкой в обе ветки покажи результат.';
  const sent = await h.api('POST', '/api/sessions/' + draft.id + '/messages', {
    text, manualSend: true, clientMessageId: 'two-open-prs', deliveryMode: 'steer',
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.sessionId ?? draft.id, draft.id);
  assert.ok(sent.body.receipt?.id);
  const after = await state();
  assert.equal(after.sessions.length, before.sessions.length);
  assert.equal(after.tasks.length, before.tasks.length);
  assert.ok(!after.sessions.find(s => s.id === draft.id).releaseIntake);
});
