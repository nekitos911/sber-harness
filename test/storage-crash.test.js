import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createStore } from '../server/store.js';

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-storage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const session = { id: 's', queue: [{ id: 'q1', text: 'first' }, { id: 'q2', text: 'second' }] };
const db = JSON.stringify({ sessions: [session], deliveryBySession: { s: { one: { state: 'queued' } } } });

test('a protected PID keeps the writer lock until the exact stale claim is verified', t => {
  const dir = directory(t);
  const marker = path.join(dir, '.store-writer');
  const owner = `${process.ppid}-1000-${'ab'.repeat(12)}`;
  fs.mkdirSync(marker);
  fs.writeFileSync(path.join(marker, owner), '');
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === process.ppid && signal === 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  for (const other of [undefined, 'different-owner']) {
    assert.throws(() => createStore(dir, other), { code: 'ELOCKED', claim: owner, ownerPid: process.ppid, claimedAt: 1000 });
    assert.deepEqual(fs.readdirSync(marker), [owner]);
  }
  const recovered = createStore(dir, owner);
  recovered.close();
  assert.equal(fs.existsSync(marker), false);
});

test('a missing primary restores both db and transcript immediately, before close', t => {
  const dir = directory(t);
  const transcript = path.join(dir, 'transcripts', 's.json');
  fs.mkdirSync(path.dirname(transcript));
  fs.writeFileSync(path.join(dir, 'db.json.bak'), db);
  fs.writeFileSync(transcript + '.bak', '[{"id":"a","text":"old"}]');
  fs.writeFileSync(transcript + 'l', '{"id":"a","text":"current"}\n');
  const store = createStore(dir);
  try {
    assert.deepEqual(store.db.sessions, [session]);
    assert.equal(store.db.deliveryBySession.s.one.state, 'queued');
    assert.equal(store.messages('s')[0].text, 'current');
    assert.equal(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'), db);
    assert.equal(fs.readFileSync(transcript, 'utf8'), fs.readFileSync(transcript + '.bak', 'utf8'));
    assert.equal(store.db.notifications.length, 2);
  } finally { store.close(); }
});

test('invalid pairs and malformed session queues retain their bytes and release the writer', t => {
  const dir = directory(t);
  const file = path.join(dir, 'db.json');
  for (const primary of ['{"t', 'null', '[]', '{}', '{"sessions":[{"queue":{}}]}']) {
    fs.writeFileSync(file, primary);
    fs.writeFileSync(file + '.bak', 'bad');
    assert.throws(() => createStore(dir), /db.json/);
    assert.equal(fs.readFileSync(file, 'utf8'), primary);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), 'bad');
  }
  fs.writeFileSync(file + '.bak', db);
  const store = createStore(dir);
  try { assert.deepEqual(store.db.sessions, [session]); }
  finally { store.close(); }
});

test('damaged lazy transcripts or complete journal records cannot be overwritten by the next message', t => {
  const dir = directory(t);
  const file = path.join(dir, 'transcripts', 's.json');
  const store = createStore(dir);
  try {
    fs.writeFileSync(file, '[null]');
    fs.writeFileSync(file + '.bak', '{');
    assert.throws(() => store.putMessage('s', { id: 'new' }), /s.json/);
    store.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), '[null]');
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), '{');
    fs.writeFileSync(file, '[]');
    const journal = '{"id":"ok"}\nbroken\n{"id":"later"}\n';
    fs.writeFileSync(file + 'l', journal);
    assert.throws(() => store.messages('s'), /2/);
    assert.equal(fs.readFileSync(file + 'l', 'utf8'), journal);
  } finally { store.close(); }
});

test('a failed backup copy leaves the last backup and primary intact', t => {
  const dir = directory(t);
  const file = path.join(dir, 'db.json');
  fs.writeFileSync(file, db);
  fs.writeFileSync(file + '.bak', 'previous');
  const store = createStore(dir);
  const fault = t.mock.method(fs, 'copyFileSync', (from, to) => {
    fs.writeFileSync(to, 'partial');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  try {
    assert.throws(() => store.commitDb(), /disk full/);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), 'previous');
    assert.equal(fs.readFileSync(file, 'utf8'), db);
  } finally { fault.mock.restore(); store.close(); }
});

test('a corrupt primary discovered during backup rotation cannot replace the last usable backup', t => {
  const dir = directory(t);
  const file = path.join(dir, 'db.json');
  fs.writeFileSync(file, db);
  fs.writeFileSync(file + '.bak', db);
  const store = createStore(dir);
  try {
    fs.writeFileSync(file, '[]');
    store.commitDb();
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), db);
    const saved = fs.readdirSync(dir).find(name => name.startsWith('db.json.corrupt-'));
    assert.equal(fs.readFileSync(path.join(dir, saved), 'utf8'), '[]');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).sessions, [session]);
  } finally { store.close(); }
});

test('orphaned temporary database or journal requires recovery instead of an empty session', t => {
  const dir = directory(t);
  const staged = path.join(dir, 'db.json.123.tmp');
  fs.writeFileSync(staged, db.slice(0, 40));
  assert.throws(() => createStore(dir), /db.json/);
  assert.equal(fs.existsSync(path.join(dir, 'db.json')), false);
  assert.equal(fs.readFileSync(staged, 'utf8'), db.slice(0, 40));
  fs.writeFileSync(path.join(dir, 'db.json'), db);
  const store = createStore(dir);
  try {
    const journal = path.join(dir, 'transcripts', 's.jsonl');
    fs.writeFileSync(journal, '{"id":"later"}\n');
    assert.throws(() => store.putMessage('s', { id: 'later' }), /s.json/);
    assert.equal(fs.readFileSync(journal, 'utf8'), '{"id":"later"}\n');
  } finally { store.close(); }
});

test('a torn final journal record is compacted before the next timer append', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'transcripts', 's.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '[{"id":"a"}]');
  fs.writeFileSync(file + 'l', '{"id":"b"}\n{"id":');
  const store = createStore(dir);
  try {
    store.putMessage('s', { id: 'c' });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).map(m => m.id), ['a', 'b', 'c']);
    assert.equal(fs.existsSync(file + 'l'), false);
    const archive = fs.readdirSync(path.dirname(file)).find(name => name.startsWith('s.jsonl.corrupt-'));
    assert.equal(fs.readFileSync(path.join(path.dirname(file), archive), 'utf8'), '{"id":"b"}\n{"id":');
  } finally { store.close(); }
});

test('kill during a DB write preserves a committed queue and journal; concurrent restarts elect one writer', { timeout: 30000 }, async t => {
  const dir = directory(t);
  function child(code) {
    const imports = `import fs from 'node:fs'; import { createStore } from ${JSON.stringify(new URL('../server/store.js', import.meta.url).href)}; const dir = process.argv[1];`;
    const proc = spawn(process.execPath, ['--input-type=module', '-e', imports + code, dir], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(proc, 'exit');
    t.after(async () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); await exit; });
    return { proc, exit, message: once(proc, 'message').then(([value]) => value) };
  }
  const writer = child(`
    const store = createStore(dir);
    store.db.sessions.push(${JSON.stringify(session)});
    store.commitDb();
    store.putMessage('s', { id: 'before' });
    store.commitTranscript('s');
    store.putMessage('s', { id: 'after' });
    setTimeout(() => {
      const write = fs.writeFileSync;
      fs.writeFileSync = (fd, data) => {
        write(fd, data.slice(0, 9));
        process.send('partial');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      };
      store.db.sessions[0].queue = [];
      store.commitDb();
    }, 350);
  `);
  assert.equal(await writer.message, 'partial');
  assert.throws(() => createStore(dir), { code: 'ELOCKED' });
  writer.proc.kill('SIGKILL');
  await writer.exit;
  const contenders = Array.from({ length: 5 }, () => child(`
    try {
      const store = createStore(dir);
      process.send({ queue: store.db.sessions[0].queue, messages: store.messages('s') });
      process.once('message', () => { store.close(); process.disconnect(); });
    } catch (e) { process.send(e.code ?? e.message); process.disconnect(); }
  `));
  const result = await Promise.all(contenders.map(c => c.message));
  const winner = result.findIndex(value => typeof value === 'object');
  assert.deepEqual(result.filter(value => value === 'ELOCKED').length, 4, JSON.stringify(result));
  assert.deepEqual(result[winner], { queue: session.queue, messages: [{ id: 'before' }, { id: 'after' }] });
  contenders[winner].proc.send('close');
  await Promise.all(contenders.map(c => c.exit));
});
