import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { startTestServer, waitFor } from './helpers.js';
import { startServer } from '../server/index.js';
import { registerSessionRoutes } from '../server/session-routes.js';
import assert from 'node:assert/strict';
import { peerMessageId, transcriptPage, transcriptSearch, transcriptRefs, transcriptContext, transcriptSkillActivity } from '../server/transcript-view.js';

test('links the exact direct tool delivery in either direction and ignores incomplete or conflicting calls', () => {
  const receipt = 'agent-' + '7'.repeat(40);
  const incoming = { kind: 'user', id: 'm_in', from: 's_a', clientMessageId: receipt, text: 'again' };
  const tool = { name: 'tool', mcpCall: 'mcp__harness__send_message', status: 'ok', input: { to: 'parent', body: 'again' },
    output: JSON.stringify({ accepted: true, target: 's_b', receipt: { clientMessageId: receipt } }) };
  const sender = { kind: 'tool', id: 'm_out', tool };
  const messages = id => id === 's_a' ? [{ ...sender, id: 'other', tool: { ...tool, output: '{}' } }, sender]
    : [{ ...incoming, id: 'other', clientMessageId: 'earlier' }, incoming];
  assert.equal(peerMessageId(messages, 's_a', 's_b', receipt), sender.id);
  assert.equal(peerMessageId(messages, 's_b', 's_a', receipt), incoming.id);
  for (const mismatch of [{ status: 'running' }, { mcpCall: 'external.send_message' }, { input: { to: 's_c' } },
    { mcpIdentityConflict: true }, { name: 'read_file' }, { output: '{' }, { outputTruncated: true }]) {
    sender.tool = { ...tool, ...mismatch };
    assert.equal(peerMessageId(messages, 's_b', 's_a', receipt), undefined);
  }
});

const list = Array.from({ length: 10 }, (_, n) => ({
  id: 'm' + n, at: n, turn: n, sessionId: 's', kind: n === 0 ? 'user' : 'assistant', text: 'line ' + n,
}));
list[1] = { ...list[1], kind: 'tool', tool: { name: 'write_file', input: { file_path: '/project/main.txt' }, output: 'large output', status: 'ok' } };
list[2] = { ...list[2], kind: 'question', question: { text: 'Решение?' } };
list[3] = { ...list[3], kind: 'tool', tool: { name: 'shell', bgShell: { state: 'running' } } };

test('pages use stable message IDs across appends and give a bounded window around an old message', () => {
  const page = (query) => transcriptPage(list, { limit: '3', ...query });
  assert.deepEqual(page({}).items.map((m) => m.id), ['m7', 'm8', 'm9']);
  const older = page({ before: 'm7' });
  assert.deepEqual(older.items.map((m) => m.id), ['m4', 'm5', 'm6']);
  assert.equal(older.before, 'm4');
  assert.equal(older.after, 'm6');
  assert.equal(older.offset, 4);
  assert.deepEqual(page({ around: 'm2' }).items.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert.deepEqual(page({ after: 'm6' }).items.map((m) => m.id), ['m7', 'm8', 'm9']);
  assert.equal(page({ before: 'missing' }), null);
});

test('поиск по чату сохраняет старый ответ и выдаёт 501-е и 1001-е совпадения отдельными страницами', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock' })).body;
  const messages = Array.from({ length: 2001 }, (_, n) => ({
    id: 'm' + n, sessionId: id, at: n, turn: n, kind: 'user', text: n % 2 ? 'другое' : 'Тема',
  }));
  fs.writeFileSync(path.join(h.dataDir, 'transcripts', id + '.json'), JSON.stringify(messages));
  const search = async suffix => (await h.api('GET', '/api/sessions/' + id + '/messages?view=search&q=тема' + suffix)).body;
  const first = await search('');
  assert.deepEqual(first, { ids: messages.filter(m => m.text === 'Тема').slice(0, 500).map(m => m.id), total: 1001 });
  assert.deepEqual(await search('&offset=0'), { ...first, offset: 0 });
  assert.deepEqual(await search('&offset=-1'), { ...first, offset: 0 });
  const second = await search('&offset=500');
  assert.equal(second.ids.length, 500);
  assert.equal(second.ids[0], 'm1000');
  assert.equal(second.ids.at(-1), 'm1998');
  assert.deepEqual(await search('&offset=1000'), { ids: ['m2000'], total: 1001, offset: 1000 });
  assert.deepEqual(await search('&offset=1001'), { ids: [], total: 1001, offset: 1001 });
});

test('поиск проекта возвращает только видимые реплики выбранных чатов и точные ID', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const project = async name => {
    const dir = path.join(h.dataDir, name);
    fs.mkdirSync(dir);
    return (await h.api('POST', '/api/workspaces', { path: dir, kind: 'folder' })).body;
  };
  const ws = await project('first');
  const open = async (w = ws) => {
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: w.id, cwd: w.path })).body;
    const rows = [
      { kind: 'user', from: 'user', text: 'внутренний запрос', displayText: 'Видимый текст' },
      { kind: 'assistant', text: 'Маяк token=private-key' },
      { kind: 'tool', text: 'Маяк', tool: { output: 'Маяк' } },
      { kind: 'thought', text: 'Маяк' },
      { kind: 'user', from: 'harness', text: 'Маяк' },
      { kind: 'assistant', imported: true, text: 'Маяк' },
      { kind: 'user', from: 'user', text: 'Текст\n\nВложения:\n1. Маяк.txt' },
    ].map((row, i) => ({ id: 'm' + i, sessionId: id, at: i, turn: 1, ...row }));
    fs.writeFileSync(path.join(h.dataDir, 'transcripts', id + '.json'), JSON.stringify(rows));
    return id;
  };
  const id = await open();
  await open(); // hidden by the sidebar
  const other = await open(await project('second'));
  const archived = await open();
  assert.equal((await h.api('PATCH', '/api/sessions/' + archived, { archived: true })).status, 200);
  const search = (q, sessionIds = [id, other, archived]) =>
    h.api('POST', '/api/workspaces/' + ws.id + '/message-search', { q, sessionIds });
  const found = await search('маяк');
  assert.deepEqual(found.body, { items: [{ sessionId: id, messageId: 'm1', text: 'Маяк token=[скрыто]' }], partial: false });
  assert.equal((await search('видимый')).body.items[0].messageId, 'm0');
  for (const q of ['внутренний', 'private-key']) assert.deepEqual((await search(q)).body.items, []);
  assert.equal((await search('ма')).status, 400);
  assert.equal((await search('маяк', Array(257).fill(id))).status, 400);
  assert.equal((await search('маяк', [123])).status, 400);
});

test('поиск проверяет видимость до чтения, делит бюджет и не открывает все истории', () => {
  const chat = { kind: 'chat', workspaceId: 'ws', role: 'solo' };
  const excluded = [{ sidebarHidden: true, pinnedAt: 1 }, { archived: true }, { system: true }, { virtual: true },
    { parentId: 'parent' }, { origin: 'cli' }, { workspaceId: 'other' }, { trusted: false }];
  const sessions = [
    ...excluded.map((props, i) => ({ ...chat, id: 'hidden' + i, ...props, lastActivityAt: 100 })),
    ...Array.from({ length: 20 }, (_, i) => ({ ...chat, id: 'chat' + i, lastActivityAt: i })),
  ];
  let search;
  const reads = [];
  const budgets = new Set();
  registerSessionRoutes({
    intake: {}, db: { sessions, workspaces: [{ id: 'ws' }] }, sessions: { chatTrusted: s => s.trusted !== false },
    route(method, url, fn) { if (url.endsWith('/message-search')) search = fn; },
    lookupMessages(id, budget) {
      reads.push(id);
      budgets.add(budget);
      if (id === 'chat19') throw Error('damaged');
      if (id === 'chat18') return null;
      return [{ id: 'hit', sessionId: id, kind: 'assistant', text: 'маяк' }];
    },
  });
  const result = search({ params: { id: 'ws' }, body: { q: 'маяк', sessionIds: sessions.map(s => s.id) } });
  assert.deepEqual(reads, Array.from({ length: 16 }, (_, i) => 'chat' + (19 - i)));
  assert.deepEqual([...budgets], [{ remaining: 24 * 1024 * 1024 }]);
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 14);
});

test('references keep the original prompt, pending question, and old background shell', () => {
  const refs = transcriptRefs(list, { bgShells: ['m3'] });
  assert.equal(refs.first.id, 'm0');
  assert.deepEqual(refs.refs.map((m) => m.id), ['m2', 'm3']);
  assert.deepEqual(transcriptSearch(list, 'решение'), { ids: ['m2'], total: 1 });
  assert.deepEqual(transcriptContext(list).map((m) => m.id), ['m0', 'm1', 'm2', 'm3']);
  assert.deepEqual(transcriptContext(list)[1].tool.input, list[1].tool.input);
  assert.equal(transcriptContext(list)[1].tool.output, null);
});

test('краткая загрузка истории откладывает большие ответы и аргументы, полный текст доступен по ID сообщения', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', title: 'Large outputs' })).body;
  const route = '/api/sessions/' + id + '/messages';
  const input = { path: 'report.yaml', nested: { document: 'spec'.repeat(16000) } };
  const output = 'a'.repeat(5999) + '🐳' + 'x'.repeat(55000);
  const row = (key, name, args, status = 'ok') => ({ id: key, at: 1, turn: 1, sessionId: id,
    text: '', kind: 'tool', tool: { id: 'tool-' + key, name, input: args, output, status } });
  const seed = [row('read', 'read_file', { path: 'readme' }), row('mcp', 'mcp__test__validate', input),
    row('failure', 'mcp__test__validate', input, 'error'), row('mail', 'mcp__harness__send_message', input),
    row('edit', 'write_file', { file_path: 'file.txt', content: output })];
  fs.writeFileSync(path.join(h.dataDir, 'transcripts', id + '.json'), JSON.stringify(seed));
  const page = (await h.api('GET', route + '?view=page&preview=1')).body;
  assert.equal(page.items.length, seed.length);
  for (const { tool } of page.items.slice(0, 2)) {
    assert.ok(tool.outputTruncated);
    assert.equal(tool.output, 'a'.repeat(5999), 'do not split a surrogate pair');
  }
  assert.deepEqual(page.items[1].tool.input, { path: input.path });
  assert.equal(page.items[1].tool.inputDeferred, true);
  assert.deepEqual(page.items.slice(2), seed.slice(2), 'preserve failures, mail and edit previews');
  assert.deepEqual((await h.api('GET', route + '/mcp/input')).body, { input });
  assert.equal((await h.api('GET', route + '/mcp/output')).body.output, output);
  assert.equal((await h.api('GET', route + '/missing/input')).status, 404);
  assert.deepEqual((await h.api('GET', route + '?view=page')).body.items, seed);
  assert.deepEqual((await h.api('GET', route)).body, seed);
});

test('краткая загрузка команд сохраняет ошибки, форматированные результаты и полный текст по запросу', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', title: 'Command output' })).body;
  const route = '/api/sessions/' + id + '/messages';
  const output = 'a'.repeat(5999) + '🐳' + 'x'.repeat(50000) + 'END';
  const seed = [
    { name: 'shell' }, { name: 'run_shell_command', exitCode: 0 }, { name: 'bash' }, { name: 'exec_command' },
    { status: 'error' }, { status: 'running' }, { stillRunning: true }, { bgShell: { state: 'running' } },
    { subSessionId: 'live' }, { exitCode: 1 }, { output: 'Command: build\nDirectory: .\nOutput: ' + output + '\nError: (none)\nExit Code: 1\nSignal: (none)\nProcess Group PGID: 1' },
    { output: JSON.stringify({ type: 'shell_result', version: 1, output, exitCode: 2 }) },
  ].map((extra, i) => ({ id: 'm' + i, at: 1, turn: 1, sessionId: id, text: '', kind: 'tool',
    tool: { id: 'tool-' + i, name: 'shell', input: { command: 'build' }, output, status: 'ok', ...extra } }));
  fs.writeFileSync(path.join(h.dataDir, 'transcripts', id + '.json'), JSON.stringify(seed));
  const page = (await h.api('GET', route + '?view=page&preview=1')).body;
  for (const { id, tool } of page.items.slice(0, 4)) {
    assert.ok(tool.outputTruncated);
    assert.equal(tool.output, 'a'.repeat(5999));
    assert.deepEqual(tool.input, { command: 'build' });
    assert.equal((await h.api('GET', route + '/' + id + '/output')).body.output, output);
  }
  // The regular view also settles abandoned calls and computes bgShell.canStop.
  const normal = (await h.api('GET', route + '?view=page')).body.items;
  assert.deepEqual(normal.slice(0, 4), seed.slice(0, 4));
  assert.deepEqual(page.items.slice(4), normal.slice(4));
  for (const { tool } of page.items.slice(4)) assert.ok(!tool.outputTruncated);
});

test('paged route preserves the old array and subscribes the tail at its cursor', async () => {
  const h = await startTestServer();
  const socket = new WebSocket(h.srv.url.replace('http:', 'ws:') + '/ws?streams=1&token=' + h.srv.token);
  const frames = [];
  socket.on('message', (raw) => frames.push(JSON.parse(raw)));
  try {
    await once(socket, 'open');
    const ready = await waitFor(() => frames.find((ev) => ev.t === 'streams.ready'));
    socket.send(JSON.stringify({ t: 'streams.limit', ids: [] }));
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', title: 'History fixture' })).body;
    const seed = Array.from({ length: 240 }, (_, n) => ({
      id: 'm' + n, at: Date.now() - 1000 + n, turn: n, sessionId: id,
      kind: n === 0 ? 'user' : 'assistant', text: 'line ' + n, from: null, tool: null,
    }));
    seed[1] = { ...seed[1], kind: 'question', question: { id: 'q1', text: 'Old question', options: [] } };
    fs.writeFileSync(path.join(h.dataDir, 'transcripts', id + '.json'), JSON.stringify(seed));
    const route = '/api/sessions/' + id + '/messages';
    assert.equal((await h.api('GET', route)).body.length, 240);
    const page = (await h.api('GET', route + '?view=page&stream=' + ready.id)).body;
    assert.equal(page.items.length, 100);
    assert.equal(page.before, 'm140');
    assert.equal(page.first.id, 'm0');
    assert.deepEqual(page.refs.map((m) => m.id), ['m1']);
    assert.equal((await h.api('GET', route + '?view=page&before=' + page.before)).body.offset, 40);
    assert.equal((await h.api('GET', route + '?view=page&around=m0')).body.offset, 0);
    assert.equal((await h.api('GET', route + '?view=page&around=missing')).status, 404);
    assert.deepEqual((await h.api('GET', route + '?view=search&q=Old+question')).body, { ids: ['m1'], total: 1 });
    await h.api('POST', route, { text: 'After snapshot' });
    const frame = await waitFor(() => frames.find((f) => f.t === 'msg' && f.sessionId === id && f.msg.text === 'After snapshot'));
    assert.equal(frame.position, 240);
    assert.ok(frame.seq > page.cursor);
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id)?.status !== 'running');
    socket.terminate();
    await h.srv.close();
    const restarted = await startServer({ configFile: h.configFile, configOverrides: h.srv.config, dataDir: h.dataDir, port: 0 });
    try {
      const after = await fetch(restarted.url + route + '?view=page&around=m1', { headers: { 'x-harness-token': restarted.token } });
      assert.equal(after.status, 200);
      const restored = await after.json();
      assert.equal(restored.offset, 0);
      assert.equal(restored.items.find((m) => m.id === 'm1')?.question.text, 'Old question');
    } finally { await restarted.close(); }
  } finally {
    socket.terminate();
    await h.close();
  }
});

test('skill activity includes old structured events outside the message window and returns bounded metadata', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', title: 'Skill history' })).body;
  const slash = fs.readFileSync(new URL('./fixtures/gigacode.slash.ndjson', import.meta.url), 'utf8').trim().split(/\r?\n/);
  const nativeCall = JSON.parse(slash[1]).message.content[0];
  const row = (n, fields = {}) => ({ id: 'm' + n, sessionId: id, at: n, turn: n, kind: 'assistant', text: 'private transcript', ...fields });
  const call = (n, name, input, status = 'ok') => row(n, { kind: 'tool', tool: { id: 'tool' + n, name, input, status, output: 'private output' } });
  const first = { name: 'early', source: 'profile', state: 'inline' };
  const history = [
    row(0, { kind: 'user' }),
    row(1, { kind: 'user', runInfo: { skillEvents: [first, first, { name: 'proposed', source: 'selection', state: 'native' }] } }),
    call(2, nativeCall.name, nativeCall.input),
    call(3, 'mcp__harness__workflow_skill', { name: 'denied', reason: 'private argument' }, 'error'),
    call(4, 'skill', { skill: 'blocked' }, 'skipped'),
    call(5, 'shell', { command: 'skill example', skill: 'example' }),
    call(6, 'mcp__unrelated__workflow_skill', { name: 'wrong-server' }),
    call(7, 'skill', JSON.stringify({ skill: 'imitation' })),
    call(8, 'skill', { skill: 'C:/private' }),
    { ...call(9, 'skill', { skill: 'imported' }), imported: true },
    row(10, { text: '{"name":"skill","input":{"skill":"imitation"}}' }),
    row(11, { kind: 'permission', turn: 3, permission: { transport: 'acp', toolId: 'tool3', resolved: 'custom-option',
      options: [{ id: 'custom-option', kind: 'reject_once' }], reason: 'private denial details' } }),
    ...Array.from({ length: 124 }, (_, n) => row(n + 12)),
  ];
  fs.writeFileSync(path.join(h.dataDir, 'transcripts', id + '.json'), JSON.stringify(history));
  const base = '/api/sessions/' + id;
  const transcript = (await h.api('GET', base + '/messages?view=page')).body;
  assert.equal(transcript.items.length, 100);
  assert.ok(transcript.items.every(m => !m.runInfo && !m.tool));
  const { status, body } = await h.api('GET', base + '/skill-activity');
  assert.equal(status, 200);
  assert.equal(body.total, 5);
  assert.deepEqual(body.items.map(({ turn, name, kind, state }) => [turn, name, kind, state]), [
    [1, 'early', 'delivery', 'inline'], [1, 'proposed', 'delivery', 'native'],
    [2, nativeCall.input.skill, 'skill', 'ok'], [3, 'denied', 'workflow_skill', 'denied'],
    [4, 'blocked', 'skill', 'skipped'],
  ]);
  assert.doesNotMatch(JSON.stringify(body), /private|args|https:|wrong-server|imitation/);
  const limited = (await h.api('GET', base + '/skill-activity?limit=2')).body;
  assert.deepEqual(limited, { ...body, items: body.items.slice(-2) });
  const { id: other } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', title: 'Separate skill history' })).body;
  const secondHistory = Array.from({ length: 205 }, (_, n) =>
    ({ ...call(n, 'skill', { skill: 'sibling' }), sessionId: other }));
  fs.writeFileSync(path.join(h.dataDir, 'transcripts', other + '.json'), JSON.stringify(secondHistory));
  const otherActivity = (await h.api('GET', '/api/sessions/' + other + '/skill-activity')).body;
  assert.equal(otherActivity.total, 205);
  assert.equal(otherActivity.items.length, 100);
  assert.equal(otherActivity.items[0].position, 105);
  assert.ok(otherActivity.items.every(item => item.name === 'sibling'));
  assert.deepEqual((await h.api('GET', base + '/skill-activity')).body, body);
  assert.equal((await h.api('GET', '/api/sessions/absent/skill-activity')).status, 404);
});

test('skill activity clamps the requested size while counting the whole transcript', () => {
  const messages = Array.from({ length: 105 }, (_, index) => ({
    kind: 'tool', turn: index, tool: { name: 'skill', input: { skill: 'example' }, status: 'ok' },
  }));
  const { items, total } = transcriptSkillActivity(messages, '10000');
  assert.equal(total, 105);
  assert.equal(items.length, 100);
  assert.equal(items[0].turn, 5);
  assert.equal(items.at(-1).turn, 104);
});

test('workflow skill activity preserves separate tool statuses on receipt turns', () => {
  const carrier = { kind: 'user', sessionId: 's', turn: 1, runInfo: {
    workflowReceiptTurns: [1, 2],
    skillEvents: [{ name: 'repeated', source: 'workflow', state: 'partial', turn: 2 }],
  } };
  const call = (id, name, status, turn) => ({
    kind: 'tool', sessionId: 's', turn,
    tool: { id, name: 'mcp__harness__workflow_skill', status, input: { name, reason: 'private' },
      output: { available: true, text: 'private', name } },
  });
  const messages = [carrier, call('a', 'earlier', 'ok', 1), call('b', 'repeated', 'ok', 2),
    call('c', 'repeated', 'running', 2), call('d', 'other', 'error', 2)];
  const page = transcriptSkillActivity(messages);
  assert.deepEqual(page.items.map(({ position, turn, name, kind, state }) => [position, turn, name, kind, state]), [
    [0, 2, 'repeated', 'delivery', 'partial'],
    [1, 1, 'earlier', 'workflow_skill', 'ok'],
    [2, 2, 'repeated', 'workflow_skill', 'ok'],
    [3, 2, 'repeated', 'workflow_skill', 'running'],
    [4, 2, 'other', 'workflow_skill', 'error'],
  ]);
  assert.deepEqual(page.workflowReceiptTurns, [1, 2]);
  assert.equal(page.total, 5);
  assert.doesNotMatch(JSON.stringify(page), /private/);
  assert.deepEqual(transcriptSkillActivity(messages, 2), { ...page, items: page.items.slice(-2) });
});
