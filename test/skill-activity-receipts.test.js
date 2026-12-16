import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../server/config.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { workflowSkillActivity } from '../server/transcript-view.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('scoped workflow_skill refusal and delivery are recorded from the Harness response only', async t => {
  const cwd = tmpDir();
  const shim = path.join(cwd, 'fixture.cmd');
  const entry = path.join(cwd, 'fixture.cjs');
  const userSettingsPath = path.join(cwd, 'settings.json');
  fs.writeFileSync(userSettingsPath, '{}');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  fs.writeFileSync(entry, 'console.log(JSON.stringify({type:"system",subtype:"init",session_id:process.env.HARNESS_SESSION_ID,tools:["skill"]})); setInterval(()=>{},1000);\n');
  for (const [name, header, body] of [
    ['manual', 'disable-model-invocation: true\n', 'private instruction'],
    ['regular', '', 'private instruction'],
    ['large', '', 'private instruction '.repeat(400)],
  ]) {
    const dir = path.join(cwd, '.gigacode', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\n' + header + '---\n' + body);
  }
  const h = await startTestServer({ agents: { fixture: { launcher: 'gigacode', transport: 'headless', command: shim,
    node: process.execPath, cliEntry: entry, userSettingsPath, modelsDiscovery: null, userHooks: false, isolatedHome: true } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, prompt: 'Проверь задачу' });
  assert.equal(opened.status, 200, opened.body.error);
  const id = opened.body.id;
  const current = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s =>
    s.id === id && s.providerTools?.skill && s.settingsPath));
  const token = JSON.parse(fs.readFileSync(current.settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN;
  const route = '/api/agent/workflow_skill';
  const call = (name, delivery) => h.api('POST', route,
    { name, phase: 'requirements', reason: 'private reason', ...(delivery && { delivery }) },
    { 'x-harness-session': id, 'x-harness-token': token });
  assert.equal((await call('manual')).body.available, false);
  assert.equal((await call('regular')).body.invocation?.tool, 'skill');
  assert.match((await call('regular', 'inline')).body.text, /private instruction/);
  assert.ok((await call('large', 'inline')).body.nextOffset > 0);
  const invalid = await h.api('POST', route, { name: 'rejected' }, { 'x-harness-session': id, 'x-harness-token': token });
  assert.equal(invalid.status, 400);
  const eventResult = await h.api('GET', '/api/sessions/' + id + '/skill-activity');
  assert.deepEqual(eventResult.body.items.map(({ name, source, state }) => [name, source, state]), [
    ['manual', 'workflow', 'unavailable'], ['regular', 'workflow', 'native'], ['regular', 'workflow', 'inline'],
    ['large', 'workflow', 'partial'],
  ]);
  assert.doesNotMatch(JSON.stringify(eventResult.body), /private|argument|rejected/);
  assert.deepEqual(eventResult.body.workflowReceiptTurns, [1]);
});

test('late workflow responses cannot be applied after the attempt or chat changes', async t => {
  const cwd = tmpDir();
  const store = createStore(cwd);
  const sessions = createSessions({ store, config: { agents: {} }, bus: { send() {} } });
  t.after(async () => { await sessions.close(); store.close(); rmrf(cwd); });
  for (const id of ['one', 'two']) {
    store.db.sessions.push({ id, kind: 'chat', status: 'idle', turnCount: 2, queue: [] });
    store.putMessage(id, { id: 'm-' + id, sessionId: id, kind: 'user', turn: 1, text: '' });
  }
  const current = { one: 'fresh-attempt', two: 'other-attempt' };
  sessions.mcpAttempt = id => ({ id: current[id] });
  const event = workflowSkillActivity({ available: false, name: 'blocked', reason: 'private' });
  sessions.recordWorkflowSkill('one', 'retired-attempt', event);
  sessions.recordWorkflowSkill('two', 'fresh-attempt', event);
  assert.ok(store.messages('one').every(m => !m.runInfo));
  assert.ok(store.messages('two').every(m => !m.runInfo));
  sessions.recordWorkflowSkill('one', 'fresh-attempt', event);
  sessions.recordWorkflowSkill('one', 'fresh-attempt', event);
  assert.deepEqual(store.messages('one')[0].runInfo.skillEvents, [
    { name: 'blocked', source: 'workflow', state: 'unavailable', turn: 2 },
  ]);
});

test('automatic prompt receipts wait for confirmed activity and preserve the delivered states', async t => {
  const cwd = tmpDir();
  const store = createStore(cwd);
  const entry = path.join(cwd, 'headless.cjs');
  fs.writeFileSync(entry, [
    'const argv = process.argv; const text = argv[argv.indexOf("-p") + 1];',
    'if (!text.includes("private automatic method")) process.exit(1);',
    'console.log(JSON.stringify({type:"system",subtype:"init",session_id:"fixture-session"}));',
    'console.log(JSON.stringify({type:"result",status:"success"}));',
  ].join('\n'));
  const config = loadConfig({ dataDir: cwd, overrides: { defaultAgent: 'mock', mcpServersFrom: null,
    agents: { mock: { command: [process.execPath, entry], modelsDiscovery: null, userHooks: false } } } });
  const sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  t.after(async () => { await sessions.close(); store.close(); rmrf(cwd); });
  let confirmed = 0;
  sessions.hooks.nativeMethodPrompt = s => {
    if (s.title === 'stop-before-send') sessions.stop(s.id);
    return { text: 'private automatic method', deliveries: [
      { name: 'whole', state: 'full', digest: 'private digest' },
      { name: 'slice', state: 'partial', offset: 1, nextOffset: 2 },
      { name: 'native', invocation: { tool: 'skill', args: { skill: 'private argument' } } },
    ], confirm() { confirmed++; } };
  };
  const stopped = await sessions.create({ cwd, title: 'stop-before-send', prompt: 'Сверь задачу' });
  await waitFor(() => stopped.status === 'stopped');
  assert.ok(store.messages(stopped.id).every(m => !m.runInfo?.skillEvents));
  assert.ok(store.messages(stopped.id).every(m => !m.runInfo?.workflowReceiptTurns));
  assert.equal(confirmed, 0);
  const sent = await sessions.create({ cwd, title: 'send', prompt: 'Сверь задачу' });
  const user = await waitFor(() => {
    const messages = store.messages(sent.id);
    const recorded = messages.find(m => m.kind === 'user' && m.runInfo?.skillEvents);
    if (['error', 'stopped'].includes(sent.status) || sent.status === 'idle' && sent.turnCount) {
      assert.ok(recorded, JSON.stringify({ status: sent.status, confirmed, messages }));
    }
    return recorded;
  });
  assert.deepEqual(user.runInfo.skillEvents, [
    { name: 'whole', source: 'automatic', state: 'inline', turn: 1 },
    { name: 'slice', source: 'automatic', state: 'partial', turn: 1 },
    { name: 'native', source: 'automatic', state: 'native', turn: 1 },
  ]);
  assert.ok(confirmed);
  await waitFor(() => sent.status === 'idle');
  assert.deepEqual(store.messages(sent.id).find(m => m.id === user.id).runInfo.skillEvents, user.runInfo.skillEvents);
  assert.deepEqual(user.runInfo.workflowReceiptTurns, [1]);
});
