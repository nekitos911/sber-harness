import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('discovery and explicit version probing do not imply authorization or open a session', async (t) => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const shim = path.join(root, 'gigacode.cmd');
  const entry = path.join(root, 'cli.cjs');
  const calls = path.join(root, 'calls.jsonl');
  fs.writeFileSync(shim, 'set "GIGACODE_PACKAGE_IDENTITY=' + '12'.repeat(32) + '"\r\n');
  fs.writeFileSync(entry, `require('node:fs').appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');\nconsole.log('26.11.141');`);
  const h = await startTestServer({ agents: { fixture: { label: 'GigaCode fixture', launcher: 'gigacode', command: shim,
    node: process.execPath, cliEntry: entry, approvalMode: 'plan' } } });
  t.after(() => h.close());
  const initial = (await h.api('GET', '/api/agents/fixture/info')).body;
  assert.equal(initial.resolved.found, true);
  assert.equal(initial.resolved.identity, true);
  assert.equal(initial.auth, 'unknown');
  assert.equal(fs.existsSync(calls), false);
  const probe = await h.api('POST', '/api/agents/fixture/connection', {});
  assert.equal(probe.status, 200);
  assert.equal(probe.body.probe.version, '26.11.141');
  assert.equal(probe.body.probe.state, 'ok');
  assert.deepEqual(JSON.parse(fs.readFileSync(calls, 'utf8')), ['--version']);
  const verified = (await h.api('GET', '/api/agents/fixture/info')).body;
  assert.equal(verified.auth, 'unknown');
  assert.equal(verified.connection.probe.version, '26.11.141');
  assert.deepEqual((await h.api('GET', '/api/state')).body.sessions, []);
  const invalid = await h.api('POST', '/api/agents/fixture/connection', { command: path.join(root, 'missing.cmd'), save: true });
  assert.equal(invalid.body.resolved.found, false);
  assert.equal(invalid.body.saved, false);
  assert.equal((await h.api('GET', '/api/settings')).body.agents.fixture.command, shim);
  fs.writeFileSync(entry, 'process.exitCode = 3;');
  const failed = (await h.api('POST', '/api/agents/fixture/connection', {})).body;
  assert.equal(failed.resolved.found, true);
  assert.equal(failed.probe.state, 'failed');
  assert.equal(failed.info.auth, 'unknown');
  fs.unlinkSync(entry);
  const stale = (await h.api('GET', '/api/agents/fixture/info')).body;
  assert.equal(stale.resolved.found, true);
  assert.equal(stale.resolved.ok, false);
  assert.equal(stale.connection.probe, null);
});

test('transport changes apply to new chats and do not switch a started chat', async (t) => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({ agents: { pinned: { label: 'Pinned', launcher: 'mock',
    command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-agent.js')], transport: 'headless' } } });
  t.after(() => h.close());
  const state = async (id) => (await h.api('GET', '/api/state')).body.sessions.find((session) => session.id === id);
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'pinned', cwd: repo, prompt: 'first turn' })).body;
  await waitFor(async () => (await state(id))?.externalSessionId && (await state(id)).status === 'idle');
  assert.equal((await h.api('PUT', '/api/settings', { agents: { pinned: { transport: 'acp' } } })).status, 200);
  assert.equal((await h.api('POST', `/api/sessions/${id}/messages`, { text: 'again' })).status, 200);
  await waitFor(async () => (await h.api('GET', `/api/sessions/${id}/messages`)).body
    .some((message) => message.kind === 'assistant' && message.text.includes('turn 2')));
  const messages = (await h.api('GET', `/api/sessions/${id}/messages`)).body;
  assert.deepEqual(messages.filter((message) => message.kind === 'user').map((message) => message.runInfo?.transport), ['headless', 'headless']);
  const info = (await h.api('GET', '/api/agents/pinned/info')).body;
  assert.equal(info.connection.transports.headless.state, 'working');
  assert.equal(info.auth, 'unknown', 'headless authorization does not establish ACP authorization');
  assert.equal((await h.api('GET', '/api/settings')).body.agents.pinned.acpIdleMin, 15);
});
