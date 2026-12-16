import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { rmrf, tmpDir, startTestServer, waitFor } from './helpers.js';

function archive(files) {
  const entries = [], index = [];
  let offset = 0;
  for (const [file, text, method = 8, mode = 0, broken = false] of files) {
    const name = Buffer.from(file), raw = Buffer.from(text);
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(broken ? 0 : crc32(raw), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(mode * 65536, 38);
    central.writeUInt32LE(offset, 42);
    entries.push(local, name, compressed);
    index.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(Buffer.concat(index).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...index, end]);
}

async function setup(t) {
  const root = tmpDir();
  const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { userHooks: false } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const create = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock',
    cwd: root, approvalMode: 'auto' })).body.id;
  const id = await create();
  const upload = async (name, data) => {
    const response = await fetch(h.srv.url + '/api/sessions/' + id + '/attachments?name=' + encodeURIComponent(name), {
      method: 'POST', headers: { 'x-harness-token': h.srv.token }, body: data });
    assert.equal(response.status, 200);
    return (await response.json()).path;
  };
  const send = async paths => {
    const text = 'Посмотри вложение #hang 30000\n\nВложения:\n' + paths.map((p, i) => (i + 1) + '. ' + p).join('\n');
    const r = await h.api('POST', '/api/sessions/' + id + '/messages', { text, clientMessageId: 'message-archive' });
    assert.equal(r.status, 200);
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id && s.pid));
  };
  const op = (args, caller = id) => h.api('POST', '/api/agent/workspace_ops', args, { 'x-harness-session': caller });
  return { root, id, op, upload, send, create };
}

test('only sent ZIPs can be listed, read in pages and extracted into a fresh private directory without a shell', async t => {
  const { upload, send, op, create } = await setup(t);
  const source = 'пакет/skills/spec/SKILL.md';
  const data = archive([[source, 'Проверь данные.'], ['notes.txt', 'ok', 0], ['empty/', '', 0]]);
  const submitted = await upload('tools (2).zip', data);
  const draft = await upload('draft.zip', data);
  await send([submitted]);
  const list = await op({ action: 'zip_list' });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.entries.some(item => item.name === source));
  const partial = await op({ action: 'zip_read', path: list.body.path, entry: source, limit: 7 });
  assert.equal(partial.body.content, 'Проверь');
  assert.equal(partial.body.nextOffset, 7);
  assert.equal((await op({ action: 'zip_read', path: draft, entry: source })).status, 404);
  assert.equal((await op({ action: 'zip_read', path: list.body.path, entry: source }, await create())).status, 404);
  const extracted = await op({ action: 'zip_extract', path: list.body.path });
  assert.equal(extracted.status, 200, JSON.stringify(extracted.body));
  const area = (await op({ action: 'areas' })).body;
  assert.equal(path.dirname(extracted.body.directory), area.temporary);
  assert.equal(fs.readFileSync(path.join(extracted.body.directory, source), 'utf8'), 'Проверь данные.');
  assert.equal(fs.readFileSync(path.join(extracted.body.directory, 'notes.txt'), 'utf8'), 'ok');
  assert.equal((await op({ action: 'read', path: path.join(extracted.body.directory, source) })).body.content, 'Проверь данные.');
  assert.ok(fs.statSync(path.join(extracted.body.directory, 'empty')).isDirectory());
});

test('long ZIP catalogues and skill pages are bounded and preserve complete Unicode text', async t => {
  const { upload, send, op } = await setup(t);
  const source = 'instructions/SKILL.md';
  const content = 'x'.repeat(15999) + '🎯 конец';
  const files = Array.from({ length: 136 }, (_, i) => ['guide-' + i + '/' + 'x'.repeat(150) + '.txt', 'ok']);
  await send([await upload('guides.zip', archive([[source, content], ...files]))]);
  const names = [];
  let offset = 0;
  do {
    const list = await op({ action: 'zip_list', offset });
    assert.equal(list.status, 200);
    assert.ok(JSON.stringify(list.body.entries).length < 16500);
    names.push(...list.body.entries.map(entry => entry.name));
    assert.ok(list.body.nextOffset == null || list.body.nextOffset > offset);
    offset = list.body.nextOffset;
  } while (offset != null);
  assert.deepEqual(names, [source, ...files.map(([name]) => name)]);
  const read = args => op({ action: 'zip_read', entry: source, ...args });
  const first = await read();
  assert.ok(first.body.content.isWellFormed());
  assert.equal(first.body.nextOffset, 15999);
  const last = await read({ offset: first.body.nextOffset });
  assert.equal(last.body.nextOffset, null);
  assert.equal(first.body.content + last.body.content, content);
  assert.equal((await read({ offset: 16000, limit: 1 })).status, 400);
});

test('invalid ZIP entries, links, checksum errors and conflicting names are rejected without publishing files', async t => {
  const { upload, send, op } = await setup(t);
  const sources = [
    archive([['../sibling.txt', 'bad']]), archive([['link', '../sibling', 0, 0o120777]]),
    archive([['bad.txt', 'bad', 8, 0, true]]), archive([['a.txt', 'one'], ['A.TXT', 'two']]),
    archive([['a.txt', 'one'], ['a.txt/sub', 'two']]), Buffer.from('not an archive'),
  ];
  const paths = [];
  for (const [i, body] of sources.entries()) paths.push(await upload('a' + i + '.zip', body));
  await send(paths);
  const area = (await op({ action: 'areas' })).body;
  for (const [i] of sources.entries()) {
    const result = await op({ action: 'zip_extract', path: 'a' + i + '.zip' });
    assert.ok([400, 409, 413].includes(result.status), JSON.stringify(result.body));
  }
  assert.deepEqual(fs.readdirSync(area.temporary), []);
});
