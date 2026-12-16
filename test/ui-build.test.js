import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter, once } from 'node:events';
import { createBus } from '../server/bus.js';
import { observeLocalUi, uiVersion } from '../server/ui-build.js';

function setup(t) {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ui-'));
  const entry = path.join(dist, 'index.html');
  const publish = version => {
    fs.writeFileSync(entry + '.next', '<html><head><meta name="harness-ui-version" content="'+version+'"></head></html>');
    fs.renameSync(entry + '.next', entry);
  };
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }));
  return { dist, entry, publish };
}

test('reads only a local version tag, never discloses an arbitrary attribute or follows a link', t => {
  const { entry, publish } = setup(t);
  assert.equal(uiVersion(entry), null);
  publish('1.2.3');
  assert.equal(uiVersion(entry), '1.2.3');
  for (const invalid of ['1.2.3-../../', '1.2.3/data', '', 'untrusted', '1.2.3\n4']) {
    publish(invalid);
    assert.equal(uiVersion(entry), null);
  }
  fs.renameSync(entry, entry + '.target');
  try { fs.symlinkSync(entry + '.target', entry); } catch (e) {
    if (e.code === 'EPERM') return;
    throw e;
  }
  assert.equal(uiVersion(entry), null);
});

test('local UI swap and rollback send one notice each, including to a reconnected tab', { timeout: 5000 }, async t => {
  const { dist, publish } = setup(t);
  publish('1.2.3');
  const bus = createBus(), sockets = new EventEmitter(), frames = [], events = new EventEmitter();
  bus.subscribe(frame => { frames.push(frame); events.emit('available', frame); });
  const close = observeLocalUi(dist, sockets, bus);
  t.after(close);
  const notices = [];
  const connect = () => sockets.emit('connection', { send(data) { notices.push(JSON.parse(data)); } });
  connect();
  assert.deepEqual(notices, [{ t: 'ui.available', version: '1.2.3' }]);
  for (const version of ['1.2.4', '1.2.3']) {
    const next = once(events, 'available');
    publish(version);
    const [frame] = await next;
    assert.equal(frame.version, version);
    assert.equal(frame.t, 'ui.available');
    connect();
    assert.equal(notices.at(-1).version, version);
  }
  assert.equal(frames.length, 2);
  close();
  assert.equal(sockets.listenerCount('connection'), 0);
});

test('no watcher and no interruption if there is no local build directory', t => {
  const { dist } = setup(t);
  const sockets = new EventEmitter();
  const close = observeLocalUi(path.join(dist, 'absent'), sockets, createBus());
  assert.equal(sockets.listenerCount('connection'), 0);
  close();
});
