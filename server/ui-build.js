// An offline install publishes immutable chunks before it atomically replaces index.html.
// A running window owns its editor buffers. Notify it, never navigate it from the server.
import fs from 'node:fs';
import path from 'node:path';

export function uiVersion(entry) {
  try {
    const stat = fs.lstatSync(entry);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const source = fs.readFileSync(entry, 'utf8');
    return source.match(/<meta\s+name=["']harness-ui-version["']\s+content=["'](\d{1,8}\.\d{1,8}\.\d{1,8})["']\s*\/?>/)?.[1] ?? null;
  } catch { return null; }
}

export function observeLocalUi(directory, sockets, bus) {
  const entry = path.join(directory, 'index.html');
  let current = uiVersion(entry);
  let watcher, timer, closed = false;
  function refresh() {
    if (closed) return;
    const version = uiVersion(entry);
    if (!version || version === current) return;
    current = version;
    bus.send({ t: 'ui.available', version });
  }
  function connected(socket) {
    // Recheck on reconnect, including after an unavailable watcher (e.g. a remounted disk).
    const version = uiVersion(entry);
    if (!version) return;
    try { socket.send(JSON.stringify({ t: 'ui.available', version })); }
    catch { /* a closing client will get the current version on its next connection */ }
  }
  try {
    if (!fs.lstatSync(directory).isDirectory()) return () => {};
    watcher = fs.watch(directory, { persistent: false }, (_, file) => {
      if (closed || file && file !== 'index.html') return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 60);
      timer.unref();
    });
    watcher.on('error', () => watcher.close());
  } catch { if (!current) return () => {}; }
  sockets.on('connection', connected);
  return () => {
    closed = true;
    clearTimeout(timer);
    watcher?.close();
    sockets.off('connection', connected);
  };
}
