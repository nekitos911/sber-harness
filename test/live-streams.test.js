import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startTestServer, waitFor } from './helpers.js';

test('a transcript snapshot subscribes its socket and cursors order the following edits', async () => {
  const h = await startTestServer();
  const base = h.srv.url.replace('http:', 'ws:') + '/ws?token=' + h.srv.token;
  const socket = new WebSocket(base + '&streams=1');
  const legacy = new WebSocket(base);
  const frames = [];
  const all = [];
  socket.on('message', (raw) => frames.push(JSON.parse(raw)));
  legacy.on('message', (raw) => all.push(JSON.parse(raw)));
  try {
    await Promise.all([once(socket, 'open'), once(legacy, 'open')]);
    const ready = await waitFor(() => frames.find((ev) => ev.t === 'streams.ready'));
    socket.send(JSON.stringify({ t: 'streams.limit', ids: [] }));
    const create = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock' })).body.id;
    const [watched, other] = await Promise.all([create(), create()]);
    const snapshot = (await h.api('GET', `/api/sessions/${watched}/messages?withCursor=1&stream=${ready.id}`)).body;
    assert.ok(Array.isArray(snapshot.items));
    assert.ok(Number.isInteger(snapshot.cursor));
    for (const id of [other, watched]) await h.api('POST', `/api/sessions/${id}/messages`, { text: 'Hello' });
    const edit = await waitFor(() => frames.find((ev) => ev.t === 'msg' && ev.sessionId === watched));
    assert.ok(edit.seq > snapshot.cursor);
    await waitFor(() => all.some((ev) => ev.t === 'msg' && ev.sessionId === other));
    assert.ok(frames.some((ev) => ev.t === 'session' && ev.session.id === other));
    assert.ok(!frames.some((ev) => ev.t === 'msg' && ev.sessionId === other));
    const state = (await h.api('GET', '/api/state')).body;
    assert.ok(state.cursor >= edit.seq);
    assert.ok(Array.isArray((await h.api('GET', `/api/sessions/${watched}/messages`)).body));
  } finally {
    socket.terminate();
    legacy.terminate();
    await h.close();
  }
});
