import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acpEvents, acpToolCall } from '../server/acp.js';

const sessionsUrl = new URL('../server/sessions.js', import.meta.url).href;
// Exercise the transcript reducer without starting a runtime or a CLI.
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== sessionsUrl) return result;
    return { ...result, source: String(result.source).replace('  return api;',
      '  return { ...api, applyEvent, runtime, finishTurn };') };
  },
});
const { createSessions, UNFINISHED_TOOL } = await import(sessionsUrl);
hook.deregister();

const frames = fs.readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line).params);
const announcement = frames.find(p => p.update?.toolCallId === 'call_edit8').update;
const permission = frames.find(p => p.toolCall?.toolCallId === 'call_edit8').toolCall;
const target = acpToolCall(permission).input.path;
const call = (id, fields = {}) => ({ ...announcement, toolCallId: id, ...fields });
const change = (id, fields) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, ...fields });
const result = (id, rawOutput = 'completed') => change(id, { status: 'completed', rawOutput });

function transcript(t) {
  const rows = new Map();
  const s = { id: 'chat', kind: 'chat', agent: 'synthetic', launcherId: 'gigacode', transport: 'acp',
    externalSessionId: 'peer', turnCount: 0, phase: null, status: 'idle', queue: [] };
  const db = { sessions: [s], workspaces: [], tasks: [] };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-acp-events-'));
  const store = { db, dataDir, save() {}, flush() {}, flushTurn() {}, messages: () => [...rows.values()],
    putMessage: (_, message) => rows.set(message.id, message),
    messageIndex: (_, id) => [...rows.keys()].indexOf(id) };
  const api = createSessions({ config: { agents: { synthetic: {} } }, store, bus: { send() {} } });
  t.after(async () => {
    await api.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const r = api.runtime(s.id);
  const begin = (provider = s.externalSessionId) => {
    s.externalSessionId = provider;
    r.turn++;
    r.cur = { assistant: null, thought: null, raw: null, tools: new Map(), subTools: new Map(), gotText: false };
    Object.assign(s, { phase: 'streaming', status: 'running' });
  };
  begin();
  return {
    begin,
    push: update => acpEvents(update).forEach(event => api.applyEvent(s, event)),
    tools: () => [...rows.values()].filter(row => row.kind === 'tool').map(row => row.tool),
    finish: () => {
      r.running = true;
      api.finishTurn(s, { turn: r.turn, sawResult: true, eventCount: 1, stderrTail: '' });
    },
  };
}

test('ACP keeps the displayed path through content-only input and requires the matching result', t => {
  const tr = transcript(t);
  tr.push(announcement);
  tr.push(change('call_edit8', { rawInput: permission.rawInput }));
  tr.push(change('call_edit8', { rawInput: { content: 'updated' } }));
  tr.push(result('another-id'));
  assert.deepEqual(tr.tools()[0].input, { path: target, content: 'updated' });
  assert.equal(tr.tools()[0].status, 'running');
  tr.finish();
  assert.deepEqual(tr.tools().map(({ status, output }) => [status, output]),
    [['error', UNFINISHED_TOOL], ['ok', '"completed"']]);
});

test('ACP enriches the same orphan result with late arguments and announcement', t => {
  const tr = transcript(t);
  tr.push(result('orphan'));
  tr.push(change('orphan', { rawInput: permission.rawInput }));
  tr.push(call('orphan'));
  tr.push(change('orphan', { rawInput: { path: 'elsewhere.txt' } }));
  tr.push(result('orphan'));
  assert.deepEqual(tr.tools().map(({ name, input, status, output }) => [name, input, status, output]),
    [['write_file', permission.rawInput, 'ok', '"completed"']]);
});

test('ACP keeps results attributed to their original editor target', t => {
  const tr = transcript(t);
  tr.push(call('matched', { rawInput: { path: 'first.txt' } }));
  tr.push(result('matched'));
  tr.push(change('matched', { rawInput: { path: 'other.txt' } }));
  tr.push(change('orphan', { rawInput: { path: 'orphan.txt' } }));
  tr.push(result('orphan'));
  tr.push(call('orphan', { rawInput: { path: 'different.txt' } }));
  tr.push(result('orphan'));
  tr.finish();
  assert.deepEqual(tr.tools().map(({ name, status, input }) => [name, status, input.path]),
    [['write_file', 'ok', 'first.txt'], ['tool', 'ok', 'orphan.txt'], ['write_file', 'error', 'different.txt']]);
});

test('ACP repeated notifications are idempotent and conflicting announcements leave no running card', t => {
  const tr = transcript(t);
  tr.push(call('replay'));
  tr.push(call('replay'));
  tr.push(result('replay'));
  tr.push(result('replay'));
  tr.push(call('collision', { rawInput: { path: 'first.txt' } }));
  tr.push(call('collision', { rawInput: { path: 'second.txt' } }));
  tr.push(call('collision', { rawInput: { path: 'first.txt' } }));
  tr.push(result('collision', 'ambiguous'));
  tr.finish();
  assert.deepEqual(tr.tools().map(({ id, status }) => [id, status]),
    [['replay', 'ok'], ['collision', 'error'], ['collision', 'error']]);
});

test('ACP fences an unfinished ID in the same provider session and accepts ordinary reuse', t => {
  const tr = transcript(t);
  tr.push(call('unfinished', { rawInput: { path: 'first.txt' } }));
  tr.push(call('finished'));
  tr.push(result('finished'));
  tr.finish();
  tr.begin();
  tr.push(call('unfinished', { rawInput: { path: 'second.txt' } }));
  tr.push(result('unfinished', 'possibly from the first turn'));
  tr.push(call('finished'));
  tr.push(result('finished'));
  assert.deepEqual(tr.tools().slice(2).map(tool => tool.status), ['running', 'ok']);
  tr.finish();
  tr.begin('new-peer');
  tr.push(call('unfinished'));
  tr.push(result('unfinished'));
  assert.equal(tr.tools().at(-1).status, 'ok');
});
