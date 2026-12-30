import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { acpEvents } from '../server/acp.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const { updates } = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-subagent-26.11.141.live.json', import.meta.url), 'utf8'));
const content = text => ({ type: 'text', text });

test('ACP carries the native parent on the whole child update, never on a sibling or a quoted tool argument', () => {
  for (const update of updates) {
    const events = acpEvents({ ...update, content: update.sessionUpdate.endsWith('chunk') ? content('child') : undefined });
    assert.ok(events.length);
    for (const event of events) assert.equal(event.parentToolId, update._meta.parentToolCallId);
  }
  const [outer, , inner] = updates;
  assert.equal(acpEvents({ ...outer, rawInput: { parentToolCallId: 'made-up' } })[0].parentToolId, undefined);
  assert.deepEqual(acpEvents({ ...inner, _meta: { ...inner._meta, parentToolCallId: inner.toolCallId } }), []);
  assert.deepEqual(acpEvents({ ...inner, _meta: { ...inner._meta, parentToolCallId: {} } }), []);
  assert.deepEqual(acpEvents({ sessionUpdate: 'plan', entries: [{ content: 'child plan' }], _meta: inner._meta }), []);
});

test('two native assistants retain distinct reads, results and immutable transcripts under one ACP parent', async t => {
  const dir = tmpDir('nested-');
  const file = path.join(dir, 'peer.mjs');
  const [start, thought, read, complete, answer, done] = updates;
  const frames = [];
  for (const id of ['left', 'right']) {
    frames.push({ ...start, toolCallId: id, rawInput: { subagent_type: 'Explore', description: id, prompt: 'Read ' + id } });
  }
  for (const id of ['right', 'left']) {
    const child = (event, data) => ({ ...event, ...data, _meta: { ...event._meta, parentToolCallId: id, subagentId: id + '-agent' } });
    frames.push(child(thought, { content: content('child status') }),
      child(read, { rawInput: { file_path: id + '.txt' } }),
      child(complete, { rawOutput: id + ' contents' }),
      child(answer, { content: content('result ' + id) }),
      { ...done, toolCallId: id, content: [content('result ' + id)] });
  }
  frames.push({ ...answer, _meta: { parentToolCallId: 'missing' }, content: content('unknown sender') },
    { sessionUpdate: 'agent_message_chunk', content: content('parent response') });
  fs.writeFileSync(file, `
    import {createInterface} from 'node:readline';
    const send = msg => console.log(JSON.stringify({jsonrpc:'2.0', ...msg}));
    createInterface({input:process.stdin}).on('line', line => {
      const {id,method}=JSON.parse(line);
      if (id == null) return;
      if (method === 'session/prompt') for (const update of ${JSON.stringify(frames)}) {
        send({method:'session/update',params:{sessionId:'fixture', update}});
      }
      send({id,result:method === 'initialize' ? {protocolVersion:1,agentCapabilities:{}}
        : method === 'session/new' ? {sessionId:'fixture'} : {stopReason:'end_turn'}});
    });
  `);
  const h = await startTestServer({ orchestration: { subagents: 'builtin' },
    agents: { mock: { transport: 'acp', command: [process.execPath, file] } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: parent, status } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: dir, prompt: 'Two reads' });
  assert.equal(status, 200);
  const history = async id => (await h.api('GET', '/api/sessions/' + encodeURIComponent(id) + '/messages')).body;
  const rows = await waitFor(async () => {
    const { sessions } = (await h.api('GET', '/api/state')).body;
    return sessions.find(s => s.id === parent.id && s.turnCount && s.status === 'idle') && sessions;
  });
  const transcript = await history(parent.id);
  assert.deepEqual(transcript.filter(m => m.tool).map(m => m.tool.name), ['agent', 'agent']);
  assert.deepEqual(transcript.filter(m => m.kind === 'assistant').map(m => m.text), ['parent response']);
  assert.equal(transcript.some(m => m.kind === 'thought'), false);
  const children = rows.filter(s => s.virtual && s.parentId === parent.id);
  assert.equal(children.length, 2);
  for (const id of ['left', 'right']) {
    const child = children.find(c => c.id === transcript.find(m => m.tool?.id === id).tool.subSessionId);
    assert.equal(child.status, 'done');
    assert.equal(child.readOnly, true);
    assert.equal(child.nativeSource, 'mock', 'the source is the configured launcher, never an inferred model');
    const messages = await history(child.id);
    const tools = messages.filter(m => m.tool).map(m => m.tool);
    assert.deepEqual(tools.map(t => [t.name, t.input.file_path, t.status]), [['read_file', id + '.txt', 'ok']]);
    assert.ok(tools[0].output.includes(id + ' contents'));
    assert.deepEqual(messages.filter(m => m.kind === 'assistant').map(m => m.text), ['result ' + id]);
    assert.equal((await h.api('POST', '/api/sessions/' + child.id + '/messages', { text: 'Not an independent worker' })).status, 409);
    for (const [method, suffix, body] of [
      ['POST', '/restart', {}], ['POST', '/restart', { keepContext: true }], ['POST', '/stop', {}],
      ['PATCH', '', { title: 'renamed' }], ['PATCH', '', { archived: true }],
      ['DELETE', '?force=1'], ['POST', '/delete-team', { children: [] }],
    ]) {
      const response = await h.api(method, '/api/sessions/' + child.id + suffix, body);
      assert.equal(response.status, 409, method + suffix);
    }
    assert.equal((await h.api('GET', '/api/state')).body.sessions.find(s => s.id === child.id).status, 'done');
    assert.equal((await history(child.id)).length, messages.length);
  }
});
