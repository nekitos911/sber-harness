import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../server/index.js';
import { launchers } from '../server/launchers.js';
import { CODE_ROOT } from '../server/config.js';
import { tmpDir, rmrf, waitFor } from './helpers.js';

const fixturePath = path.join(CODE_ROOT, 'test', 'fixtures');
const fixture = fs.readFileSync(path.join(fixturePath, 'gigacode.acp-followup.synthetic.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
const { method, params } = fixture[1];
const parse = launchers.gigacode.acpFollowup;

test('GigaCode 26.11.141: observed ACP notification is parsed after end_turn', () => {
  const capture = JSON.parse(fs.readFileSync(path.join(fixturePath, 'gigacode.acp-followup.live.json'), 'utf8'));
  const [response, notification] = capture.frames;
  assert.equal(capture.source.kind, 'observed_live_acp');
  assert.equal(response.result.stopReason, 'end_turn');
  assert.equal(Object.hasOwn(notification, 'id'), false);
  assert.deepEqual(parse(notification.method, notification.params), {
    sessionId: 'demo-session', promptId: 'demo-prompt', text: 'Demo follow-up.',
  });
});

test('GigaCode accepts only the v1 follow-up shape (synthetic fixture)', () => {
  assert.deepEqual(parse(method, params), { sessionId: params.sessionId, promptId: params.promptId, text: params.suggestion });
  for (const patch of [{v:2}, {sessionId: null}, {promptId: 2}, {promptId: ' '}, {suggestion: ''}, {suggestion: ' '.repeat(3)}, {suggestion: 'a'.repeat(501)}]) {
    assert.equal(parse(method, { ...params, ...patch }), null);
  }
  assert.equal(parse('session/update', params), undefined);
  assert.equal(launchers.mock.acpFollowup, undefined);
});

test('a follow-up survives two turns without suggestions and rejects replay across a new answer (synthetic peer)', async () => {
  const root = tmpDir();
  const cwd = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(cwd);
  const shim = path.join(root, 'gigacode.cmd');
  fs.writeFileSync(shim, `set GIGACODE_PACKAGE_IDENTITY=${'a'.repeat(64)}\n`);
  const configFile = path.join(root, 'harness.config.json');
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  const options = {
    port: 0, dataDir, configFile, configOverrides: {
      workspaces: { root: cwd }, defaultAgent: 'gigacode', mcpServersFrom: null, history: { adopt: false }, agents: {
        gigacode: { transport: 'acp', command: shim, node: process.execPath,
          cliEntry: path.join(fixturePath, 'synthetic-followup-peer.mjs'), isolatedHome: true, modelsDiscovery: null },
      },
    },
  };
  let server = await startServer(options);
  const api = async (method, route, body) => {
    const response = await fetch(server.url + '/api' + route, {
      method, headers: { 'x-harness-token': server.token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  const socket = new WebSocket(server.url.replace('http:', 'ws:') + '/ws?token=' + server.token);
  const frames = [];
  socket.on('message', (json) => frames.push(JSON.parse(json)));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const get = async (id) => (await api('GET', '/state')).sessions.find((s) => s.id === id);
  const next = async (id, text) => {
    const prior = (await get(id)).turnCount;
    await api('POST', '/sessions/' + id + '/messages', { text });
    return waitFor(async () => { const s = await get(id); return s.turnCount > prior && s.status === 'idle' ? s : null; });
  };
  const offers = (id, turn) => frames.filter((frame) => frame.t === 'session' && frame.session.id === id && frame.session.promptSuggestion?.turn === turn)
    .map((frame) => frame.session.promptSuggestion);
  try {
    // Replay the captured result and notification on the first interactive prompt.
    const early = await api('POST', '/sessions', { kind: 'chat', agent: 'gigacode', cwd, prompt: '#followup-live' });
    assert.equal(early.role, 'coordinator');
    await waitFor(() => offers(early.id, 1).some(o => o.text === 'Demo follow-up.'), { what: 'first-turn suggestion' });
    const { id } = await api('POST', '/sessions', { kind: 'chat', agent: 'gigacode', cwd, prompt: 'Первое сообщение' });
    await waitFor(async () => { const s = await get(id); return s.turnCount === 1 && s.finishedAt && s.status === 'idle'; });
    assert.equal(offers(id, 1).length, 0);
    const second = await next(id, 'Второе сообщение #followup-none');
    assert.equal(second.turnCount, 2);
    assert.deepEqual(offers(id, 2), []);
    const third = await next(id, 'Третье сообщение #followup-live');
    assert.equal(third.turnCount, 3);
    await waitFor(() => offers(id, 3).length);
    assert.deepEqual([...new Set(offers(id, 3).map((o) => o.text))], ['Demo follow-up.']);

    const fourth = await next(id, 'Четвёртое сообщение #followup-late');
    assert.equal(fourth.turnCount, 4);
    assert.equal(fourth.externalSessionId, second.externalSessionId);
    await waitFor(() => offers(id, 4).length);
    assert.deepEqual([...new Set(offers(id, 4).map((o) => o.text))], [params.suggestion]);
    assert.ok(frames.some((frame) => frame.t === 'session' && frame.session.id === id
      && frame.session.turnCount === 4 && frame.session.status === 'running' && !frame.session.promptSuggestion));

    const bound = await next(id, '#followup-bound');
    await waitFor(() => offers(id, bound.turnCount).length);
    assert.deepEqual([...new Set(offers(id, bound.turnCount).map((o) => o.text))], [params.suggestion]);
    assert.equal((await get(id)).promptSuggestion, undefined, 'GET /state snapshot has no ephemeral text');
    assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'), /promptSuggestion/);
    const invalid = await next(id, '#followup-invalid');
    assert.equal(offers(id, invalid.turnCount).length, 0);
    const trailing = await next(id, '#followup-trailing');
    assert.equal(offers(id, trailing.turnCount).length, 0);
    const expired = await next(id, '#followup-expire');
    const diagnosticPath = path.join(dataDir, 'runs', id, 'stderr.log');
    await waitFor(() => fs.readFileSync(diagnosticPath, 'utf8').includes('follow-up ignored: expired prompt'), { timeout: 18_000 });
    assert.equal(offers(id, expired.turnCount).length, 0);
    const diagnostic = fs.readFileSync(path.join(dataDir, 'runs', id, 'stderr.log'), 'utf8');
    for (const reason of ['duplicate', 'invalid frame', 'foreign session', 'foreign prompt', 'no completed prompt', 'expired prompt']) {
      assert.equal(diagnostic.split('follow-up ignored: ' + reason).length, 2, 'one diagnostic for ' + reason);
    }
    assert.doesNotMatch(diagnostic, /Demo follow-up|demo-prompt|other-session/);

    const fresh = await api('POST', '/sessions', { kind: 'chat', agent: 'gigacode', cwd, prompt: 'Первый ход перед перезапуском' });
    await waitFor(async () => { const s = await get(fresh.id); return s.turnCount === 1 && s.finishedAt && s.status === 'idle'; });
    const last = await next(fresh.id, 'Второй ход перед перезапуском');
    await waitFor(() => offers(fresh.id, last.turnCount).length);
    socket.terminate();
    await server.close();
    server = await startServer(options);
    assert.equal((await get(fresh.id)).promptSuggestion, undefined, 'restart must not restore a published suggestion');
  } finally { socket.terminate(); await server.close(); rmrf(root); }
});
