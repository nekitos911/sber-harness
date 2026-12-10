import { randomUUID } from 'node:crypto';

const BUFFER_LIMIT = 4 * 1024 * 1024;

/** Legacy clients receive every chat. Modern clients subscribe when fetching a transcript. */
export function attachLiveStreams(wss, bus, sessions) {
  const views = new Map();
  const encoded = new WeakMap();
  wss.on('connection', (ws, req) => {
    const terminals = new Set();
    const watched = new Set();
    const scoped = new URL(req.url, 'http://localhost').searchParams.get('streams') === '1';
    const viewId = scoped ? randomUUID() : null;
    let filtered = false;
    function send(frame) {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > BUFFER_LIMIT) {
        ws.close(1013, 'resync');
        return;
      }
      try {
        let text = encoded.get(frame);
        if (text === undefined) { text = JSON.stringify(frame); encoded.set(frame, text); }
        ws.send(text);
      } catch { /* a closing client does not prevent other clients from receiving the frame */ }
    }
    if (viewId) {
      views.set(viewId, watched);
      send({ t: 'streams.ready', id: viewId });
    }
    const unsubscribe = bus.subscribe((frame) => {
      if (frame.t === 'term' && !terminals.has(frame.id)) return;
      if (filtered && frame.t === 'msg' && !watched.has(frame.sessionId)) return;
      if (frame.t === 'session.del') watched.delete(frame.id);
      send(frame);
    });
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (viewId && m?.t === 'streams.unwatch') { watched.delete(m.id); return; }
      if (viewId && !filtered && m?.t === 'streams.limit' && Array.isArray(m.ids)) {
        for (const id of m.ids) if (typeof id === 'string' && sessions.find(id)) watched.add(id);
        filtered = true;
        return;
      }
      if (!m || typeof m.id !== 'string' || !sessions.find(m.id)) return;
      if (m.t === 'term.attach') {
        terminals.add(m.id);
        send({ t: 'term.replay', id: m.id, data: sessions.termReplay(m.id) });
      } else if (m.t === 'term.detach') terminals.delete(m.id);
      else if (m.t === 'term.in') sessions.termInput(m.id, m.data);
      else if (m.t === 'term.resize') sessions.termResize(m.id, m.cols, m.rows);
    });
    ws.on('close', () => { unsubscribe(); if (viewId) views.delete(viewId); });
    ws.on('error', () => {});
  });
  return {
    // Called in the same synchronous section as the HTTP snapshot. All subsequent edits go to this socket.
    watch(viewId, sid) { if (sessions.find(sid)) views.get(viewId)?.add(sid); },
  };
}
