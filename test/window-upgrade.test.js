import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

// Same-origin browser requests from a tab kept open over the upgrade.
const browser = { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' };

async function setup(t) {
  const cwd = tmpDir('window-upgrade-');
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  return { cwd, api: h.api };
}

test('an older window cannot delete a chat or a team without a current confirmation', async t => {
  const { api, cwd } = await setup(t);
  const chat = async () => (await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body.id;
  const id = await chat();
  const url = '/api/sessions/' + id;
  const { confirmation } = (await api('GET', url + '/deletion-preview')).body;
  assert.ok(confirmation);
  assert.equal((await api('POST', url + '/delete-team', { children: [] }, browser)).status, 409);
  assert.equal((await api('DELETE', url + '?force=1', undefined, browser)).status, 409);
  assert.equal((await api('DELETE', url + '?confirmation=' + confirmation, undefined, browser)).status, 200);
  assert.equal((await api('DELETE', '/api/sessions/' + await chat())).status, 200, 'legacy HTTP client');
});

test('an older window cannot edit, move or remove a task without its original tracker binding', async t => {
  const { api } = await setup(t);
  const { id } = (await api('POST', '/api/tasks', { title: 'Проверить привязку' })).body;
  const url = '/api/tasks/' + id;
  for (const [method, suffix, body] of [
    ['PATCH', '', { title: 'Старая правка' }], ['POST', '/move', { status: 'review' }],
    ['POST', '/import-children', {}], ['POST', '/tracker-status', { transition: 'review' }],
    ['DELETE', '', { expectedSource: null }], ['DELETE', '', undefined],
  ]) {
    const reply = await api(method, url + suffix, body, browser);
    assert.equal(reply.status, 409, method + suffix);
    assert.match(reply.body.error, /обновлённое окно/i);
  }
  const binding = { expectedExternalId: null, expectedSource: null };
  assert.equal((await api('PATCH', url, { ...binding, title: 'Новая правка' }, browser)).body.title, 'Новая правка');
  assert.equal((await api('DELETE', url, binding, browser)).status, 200);
});

test('an older window cannot discard edits made since its confirmation dialog opened', async t => {
  const { api, cwd } = await setup(t);
  makeRepo(cwd);
  const file = path.join(cwd, 'file.txt');
  const selected = { cwd, paths: ['file.txt'] };
  fs.writeFileSync(file, 'original');
  const preview = async () => (await api('POST', '/api/git/discard-preview', selected, browser)).body.snapshot;
  const discard = snapshot => api('POST', '/api/git/discard', { ...selected, confirm: true, snapshot }, browser);
  const old = await preview();
  assert.ok(old);
  fs.writeFileSync(file, 'another window');
  assert.equal((await discard()).status, 409);
  assert.equal((await discard(old)).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'another window');
  assert.equal((await discard(await preview())).status, 200);
  assert.equal(fs.existsSync(file), false);
});
