import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { rmrf, tmpDir } from './helpers.js';
import { livePlan, publishUi, waitForHandoff, replaceProgram, restoreProgram, snapshotFiles, reserveUpdate } from '../scripts/live-update.js';
import { createStore } from '../server/store.js';

const digest = text => createHash('sha256').update(text).digest('hex');
const page = 'web/dist/index.html';
const stamp = 'web/dist/build.json';
const oldFile = 'web/dist/assets/old-abcDEF01.js';
const newFile = 'web/dist/assets/new-k31pZ0_y.js';
const shared = 'web/dist/assets/font-jFg72_qz.woff2';
const src = 'server/main.js';

function setup(t) {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const root = path.join(temp, 'live'), stage = path.join(temp, 'stage'), backup = path.join(temp, 'backup');
  for (const dir of [root, stage, backup]) fs.mkdirSync(dir);
  function put(dir, name, data) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return digest(data);
  }
  function snap(dir, version, js) {
    const index = '<html><head><meta name="harness-ui-version" content="'+version+'"></head><script type="module" src="/'+js.slice(9)+'"></script></html>';
    return { format: 1, version, buildVersion: version, lockVersion: version, lockRootVersion: version,
      product: { [src]: put(dir, src, version) }, dist: {
        [stamp]: put(dir, stamp, JSON.stringify({ version })), [page]: put(dir, page, index),
        [js]: put(dir, js, version), [shared]: put(dir, shared, 'font') } };
  }
  const old = snap(root, '0.1.1', oldFile), next = snap(stage, '0.1.2', newFile);
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const scope = { root, stage, backup, plan: livePlan(old, next) };
  put(root, 'data/db.json', 'active');
  put(root, 'data/transcripts/current.jsonl', 'line one\n');
  put(root, 'harness.config.local.json', 'local');
  return { ...scope, put, read, old, next };
}

test('a bundled Monaco font may be updated only with a fingerprinted asset name', t => {
  const x = setup(t);
  x.next.dist['web/dist/assets/codicon-MIjLT6Vj.ttf'] = digest('font');
  assert.doesNotThrow(() => livePlan(x.old, x.next));
  x.next.dist['web/dist/assets/codicon.ttf'] = digest('other');
  assert.throws(() => livePlan(x.old, x.next), /fingerprinted/);
});

test('Windows launcher migration checks both paths and can roll back the rename', async t => {
  const x = setup(t);
  const old = 'start-harness.cmd', next = 'run-harness.cmd';
  x.old.product[old] = x.put(x.root, old, 'previous');
  assert.throws(() => livePlan(x.old, x.next), /Removal/);
  x.next.product[next] = x.put(x.stage, next, 'current');
  x.plan = livePlan(x.old, x.next);
  snapshotFiles(x);
  await publishUi(x, async () => {});
  x.put(x.root, old, 'local');
  assert.throws(() => replaceProgram(x, () => {}), /Unexpected change/);
  assert.equal(x.read(old), 'local');
  x.put(x.root, old, 'previous');
  replaceProgram(x, () => {});
  assert.equal(x.read(next), 'current');
  assert.ok(!fs.existsSync(path.join(x.root, old)));
  restoreProgram(x, () => {});
  assert.equal(x.read(old), 'previous');
  assert.ok(!fs.existsSync(path.join(x.root, next)));
});

test('live UI is visible only after all assets, while processes, history and older lazy chunks survive', async t => {
  const x = setup(t), calls = [];
  snapshotFiles(x);
  await publishUi(x, async (file, hash) => {
    calls.push(file);
    assert.equal(digest(x.read(file)), hash);
    assert.ok(x.read(page).includes(file === page ? '0.1.2' : '0.1.1'));
    fs.appendFileSync(path.join(x.root, 'data/transcripts/current.jsonl'), file + '\n');
  });
  assert.equal(calls.at(-1), page);
  assert.ok(calls.includes(newFile));
  assert.equal(x.read(oldFile), '0.1.1');
  assert.equal(x.read(newFile), '0.1.2');
  assert.equal(x.read(src), '0.1.1');
  assert.equal(x.read(stamp), '{"version":"0.1.1"}');
  const transcript = x.read('data/transcripts/current.jsonl');
  assert.ok(transcript.startsWith('line one\n'));
  assert.ok(transcript.includes(page));
  assert.throws(() => replaceProgram(x, () => { throw Error('writer present'); }), /writer present/);
  assert.equal(x.read(src), '0.1.1');
  replaceProgram(x, () => {});
  assert.equal(x.read(src), '0.1.2');
  assert.equal(x.read(stamp), '{"version":"0.1.2"}');
  assert.equal(x.read('harness.config.local.json'), 'local');
  restoreProgram(x, () => {});
  assert.equal(x.read(src), '0.1.1');
  assert.ok(x.read(page).includes('0.1.1'));
  assert.equal(x.read(newFile), '0.1.2', 'a window might still be reading the new build');
  assert.equal(x.read('data/transcripts/current.jsonl'), transcript);
});

test('rejects mixed paths, changed stable assets, symlinks, forged assets and stale updates', async t => {
  const x = setup(t);
  for (const name of ['web/dist/sw.js', 'data/db.json', 'web/dist/assets/../../bad-xxxxxxxx.js',
    'web/dist/assets/MIXED.js', 'web/dist/assets/foo\\etc-zzxxzzxx.js']) {
    assert.throws(() => livePlan(x.old, { ...x.next, dist: { ...x.next.dist, [name]: digest('x') } }));
  }
  for (const name of ['data/db.json', 'harness.config.local.json', 'server/../../boot.js', 'scripts/node_modules/x.js']) {
    assert.throws(() => livePlan(x.old, { ...x.next, product: { ...x.next.product, [name]: digest('z') } }));
  }
  assert.throws(() => livePlan(x.old, { ...x.next, dist: { ...x.next.dist, [shared]: digest('tampered') } }));
  assert.throws(() => livePlan(x.old, x.old));
  snapshotFiles(x);
  x.put(x.stage, newFile, 'changed');
  await assert.rejects(publishUi(x, async () => {}));
  assert.equal(digest(x.read(page)), x.old.dist[page]);
  x.put(x.stage, newFile, '0.1.2');
  x.put(x.root, newFile, 'unrelated');
  await assert.rejects(publishUi(x, async () => {}));
  assert.equal(x.read(newFile), 'unrelated');
  assert.equal(digest(x.read(page)), x.old.dist[page]);
});

test('a symlink cannot redirect a staged or installed path', async t => {
  const x = setup(t);
  snapshotFiles(x);
  const target = path.join(x.stage, newFile);
  fs.renameSync(target, target + '.elsewhere');
  if (process.platform === 'win32') {
    const dir = path.dirname(target);
    fs.renameSync(target + '.elsewhere', target);
    fs.renameSync(dir, dir + '.elsewhere');
    fs.symlinkSync(dir + '.elsewhere', dir, 'junction');
  } else fs.symlinkSync(target + '.elsewhere', target);
  await assert.rejects(publishUi(x, async () => {}));
  assert.equal(digest(x.read(page)), x.old.dist[page]);
});

test('failed HTML smoke switches back without deleting chunks already visible to clients', async t => {
  const x = setup(t);
  snapshotFiles(x);
  await assert.rejects(publishUi(x, async file => { if (file === page) throw Error('smoke'); }), /smoke/);
  assert.equal(digest(x.read(page)), x.old.dist[page]);
  assert.equal(x.read(newFile), '0.1.2');
  assert.equal(x.read('data/db.json'), 'active');
});

test('rollback preserves any file changed outside the installer', async t => {
  const x = setup(t);
  snapshotFiles(x);
  await publishUi(x, async () => {});
  x.put(x.root, src, 'someone else');
  assert.throws(() => replaceProgram(x, () => {}));
  assert.throws(() => restoreProgram(x, () => {}));
  assert.equal(x.read(src), 'someone else');
});

test('a changing profile or accepted request restarts the quiet window, not the user command', async () => {
  let index = 0, closed = 0;
  const samples = [null, 'first', null, 'second', 'third', 'third', null, 'fourth', 'fourth'];
  const finalSample = await waitForHandoff({
    sample: async () => {
      const row = samples[index++];
      return row && { key: row, instanceId: 'live' };
    },
    shutdown: async observed => {
      assert.equal(observed.instanceId, 'live');
      return ++closed === 1 ? 'busy' : 'stopped';
    },
    wait: async () => { assert.ok(index < 10); },
  });
  assert.equal(index, samples.length);
  assert.equal(closed, 2);
  assert.equal(finalSample.key, 'fourth');
});

test('does not repeat an ambiguous shutdown or attempt to switch a cancelled update', async () => {
  const cancel = new AbortController();
  const stable = { instanceId: 'live', key: 'stable' };
  let requests = 0;
  const handlers = { sample: async () => stable, wait: async () => {},
    shutdown: async () => { requests++; throw Error('outcome unknown'); } };
  await assert.rejects(waitForHandoff(handlers), /outcome unknown/);
  assert.equal(requests, 1);
  cancel.abort();
  await assert.rejects(waitForHandoff({ ...handlers, signal: cancel.signal }), { name: 'AbortError' });
  assert.equal(requests, 1);
});

test('blocks a competing launcher through the source switch, and never takes a live store', t => {
  const data = tmpDir();
  t.after(() => rmrf(data));
  const prior = createStore(data);
  assert.throws(() => reserveUpdate(data, digest('test')));
  prior.close();
  const lock = reserveUpdate(data, digest('test'));
  lock.check();
  assert.throws(() => reserveUpdate(data, digest('test')));
  assert.throws(() => createStore(data));
  lock.check();
  lock.release();
  const ready = createStore(data);
  assert.throws(() => lock.release());
  ready.close();
});

test('a predecessor without the handoff contract can only report a quiet preview', async () => {
  const preview = await waitForHandoff({ sample: async () => ({ instanceId: 'old', key: 'same' }),
    wait: async () => {}, shutdown: async () => 'prepared' });
  assert.equal(preview.outcome, 'prepared');
});
