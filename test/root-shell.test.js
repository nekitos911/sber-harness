import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAcp } from '../server/acp.js';
import { rootShellAllowed, sessionSettings } from '../server/launchers.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const peer = fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url));
const shell = 'run_shell_command';
const editors = ['write_file', 'edit', 'replace', 'apply_patch'];
const rootLead = cwd => ({ id: 'root', cwd, kind: 'chat', agent: 'fixture', role: 'coordinator',
  routingId: 'run', atRoot: true, readOnly: true, workspaceFence: true, workRoute: { state: 'ready', executionMode: 'solo' },
  approvalMode: 'default', delegatedApprovalMode: 'auto', transport: 'acp' });
const profile = cwd => ({ launcher: 'gigacode', transport: 'acp', approvalMode: 'auto', userSettingsPath: path.join(cwd, 'profile.json') });

test('trusted full-access implementation roles can use shell without opening review and planning roles', t => {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const cfg = profile(cwd);
  for (const intent of ['implement-sdd', 'implement-description']) {
    const workflow = { harness: true, intent };
    const lead = { ...rootLead(cwd), workflow };
    assert.equal(rootShellAllowed(lead, cfg), true);
    const exclusions = sessionSettings({ session: lead, agentCfg: cfg, rootShell: true, rootEditors: editors,
      harnessMcp: { command: process.execPath }, agentMcpServers: {} }).tools.exclude;
    for (const tool of [shell, ...editors]) assert.ok(!exclusions.includes(tool), tool);
    assert.equal(rootShellAllowed({ ...lead, workRoute: { ...lead.workRoute, workspaceIds: ['selected'] } }, cfg), false);
    assert.equal(rootShellAllowed({ ...lead, taskId: 'task', workRoute: { ...lead.workRoute, taskId: 'task' } }, cfg), true);
    const writer = { ...lead, parentId: 'owner', role: 'worker', readOnly: false, fullTeamWriter: true, plan: { access: 'write' } };
    assert.equal(rootShellAllowed(writer, cfg), true);
    for (const patch of [{ fullTeamWriter: false }, { plan: { access: 'read' } }, { role: 'reviewer' }, { readOnly: true }]) {
      assert.equal(rootShellAllowed({ ...writer, ...patch }, cfg), false);
    }
    for (const role of [lead, writer]) {
      for (const patch of [{ approvalMode: 'plan' }, { delegatedApprovalMode: 'auto-edit' }, { investigationOnly: true },
        { acpRecovery: {} }, { workflowVerifier: {} }, { independentReview: true }, { blindReview: true }, { stopping: true }]) {
        assert.equal(rootShellAllowed({ ...role, ...patch }, cfg), false);
      }
      assert.equal(rootShellAllowed(role, { ...cfg, settings: { tools: { exclude: [shell] } } }), false);
    }
  }
});

test('full access exposes shell and file tools together for the ordinary lead only', t => {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const lead = rootLead(cwd), cfg = profile(cwd);
  const excludes = (session = lead, agentCfg = cfg, extra) => sessionSettings({ session, agentCfg, rootShell: true, rootEditors: editors,
    harnessMcp: { command: process.execPath }, ...extra }).tools.exclude;
  for (const mode of ['auto', 'auto-full']) {
    const list = excludes({ ...lead, delegatedApprovalMode: mode });
    assert.ok(!list.includes(shell));
    for (const name of editors) assert.ok(!list.includes(name), name);
    for (const name of ['agent', 'fork', 'save_memory']) assert.ok(list.includes(name));
  }
  for (const patch of [
    { delegatedApprovalMode: 'default' }, { delegatedApprovalMode: 'auto-edit' }, { delegatedApprovalMode: 'plan' },
    { approvalMode: 'plan' }, { atRoot: false }, { parentId: 'parent' }, { routingId: null }, { readOnly: false },
    { role: 'reviewer' }, { role: 'worker' }, { plan: { access: 'write' } }, { orchestrationPlan: { id: 'plan' } },
    { workRoute: { state: 'selection_required' } }, { workRoute: { state: 'ready', executionMode: 'plan' } },
    { workflow: { harness: true } }, { workflow: { intent: 'draft-sdd' } }, { investigationOnly: true },
    { workflowVerifier: {} }, { sddParticipant: {} }, { acpRecovery: {} }, { stopping: true }, { transport: 'headless' },
  ]) {
    const list = excludes({ ...lead, ...patch });
    for (const name of [shell, ...editors]) assert.ok(list.includes(name), JSON.stringify(patch) + ' ' + name);
  }
  assert.ok(editors.every(name => excludes(lead, cfg, { acpRecovery: true }).includes(name)));
  assert.ok(editors.every(name => excludes(lead, cfg, { rootEditors: [] }).includes(name)));
  assert.ok(excludes(lead, cfg, { acpRecovery: true }).includes(shell));
  assert.ok(excludes(lead, cfg, { rootShell: false }).includes(shell));
  assert.ok(excludes(lead, { ...cfg, approvalModes: ['default'] }).includes(shell));
  assert.ok(excludes(lead, { ...cfg, settings: { tools: { exclude: [shell] } } }).includes(shell));
  assert.ok(excludes(lead, { ...cfg, settings: { permissions: { deny: ['run_shell_command(node)'] } } }).includes(shell));
  fs.writeFileSync(cfg.userSettingsPath, JSON.stringify({ tools: { exclude: [shell] } }));
  assert.equal(rootShellAllowed(lead, cfg), false);
  assert.ok(editors.every(name => !excludes().includes(name)));
  fs.writeFileSync(cfg.userSettingsPath, JSON.stringify({ tools: { exclude: ['write_file', 'custom'] } }));
  assert.ok(['write_file', 'custom'].every(name => excludes().includes(name)));
  fs.writeFileSync(cfg.userSettingsPath, '{}');
  fs.mkdirSync(path.join(cwd, '.gigacode'));
  fs.writeFileSync(path.join(cwd, '.gigacode', 'settings.json'), JSON.stringify({ tools: { exclude: [shell] } }));
  assert.equal(rootShellAllowed(lead, cfg), false);
});

test('warm ACP uses the current root grant, exact builtin identity and one-time option', { timeout: 15000 }, async t => {
  const cwd = tmpDir();
  const acp = createAcp();
  t.after(async () => { acp.close(); await acp.waitForRetired('root'); rmrf(cwd); });
  const session = rootLead(cwd);
  const agentCfg = profile(cwd);
  const pending = fs.readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line).params.update).find(u => u?.toolCallId === 'call_shell4');
  const toolCall = { toolCallId: pending.toolCallId, _meta: { toolName: shell }, rawInput: { command: 'echo fixture' } };
  const options = [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }];
  const valid = { updates: [pending], toolCall, options };
  let pid, lastEvents;
  async function run(calls, rootShell, live) {
    const events = [];
    const result = await acp.turn({ sid: 'root', agent: 'fixture', launcher: { id: 'mock', acpArgs: () => [] },
      command: { file: process.execPath, args: [peer] }, cwd, roots: [cwd], idleMs: 0,
      env: { ...process.env, MOCK_PERMISSION_FRAMES: '1' }, logFile: path.join(cwd, 'log'),
      ctx: { session, agentCfg, rootShell, rootShellAllowed: () => live, harnessMcp: { command: process.execPath } },
      prompt: JSON.stringify({ calls, stopReason: 'end_turn' }), onEvent: e => events.push(e) }).done;
    assert.equal(result.error, null);
    lastEvents = events;
    pid ??= acp.pid('root');
    assert.equal(acp.pid('root'), pid);
    return JSON.parse(events.find(e => e.type === 'text').text);
  }
  const denied = { outcome: 'cancelled' };
  const once = { outcome: 'selected', optionId: 'once' };
  const rawInput = { command: 'build.cmd', run_in_background: true };
  const background = { ...valid, toolCall: { ...toolCall, rawInput } };
  assert.deepEqual(await run([background], true, true), [once]);
  assert.deepEqual(lastEvents.find(e => e.approvedShell)?.input, rawInput);
  assert.deepEqual(await run([background], true, false), [denied]);
  assert.equal(lastEvents.some(e => e.approvedShell), false);
  assert.deepEqual(await run([valid, { ...valid, updates: [] }], true, true), [once, denied]);
  assert.deepEqual(await run([valid], true, false), [denied]);
  assert.deepEqual(await run([valid], false, true), [denied]);
  for (const invalid of [
    { updates: [] }, { options: options.slice(0, 1) }, { options: [{ optionId: 'allow' }] },
    { options: [...options, { optionId: 'once', kind: 'allow_always' }] },
    { toolCall: { ...toolCall, _meta: { toolName: shell, serverId: 'harness' } } },
    { toolCall: { ...toolCall, _meta: {}, title: shell } },
    { toolCall: { ...toolCall, _meta: { toolName: shell, provenance: 'mcp', serverId: 'fixture' } } },
    { toolCall: { ...toolCall, toolCallId: 'other' } },
    { toolCall: { ...toolCall, rawInput: {} } },
    { updates: [{ ...pending, rawInput: { command: 'different' } }] },
    { updates: [{ ...pending, _meta: { toolName: 'write_file', provenance: 'builtin' } }] },
    { updates: [pending, { ...pending, sessionUpdate: 'tool_call_update', status: 'completed' }] },
  ]) assert.deepEqual(await run([{ ...valid, ...invalid }], true, true), [denied], JSON.stringify(invalid));
});

test('ordinary GigaCode root respects inherited full access and shield changes on the same ACP chat', { timeout: 30000 }, async t => {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  fs.mkdirSync(root);
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const log = path.join(temp, 'prompts.jsonl');
  const h = await startTestServer({ workspaces: { root, repos: [] }, defaultAgent: 'fixture', agents: {
    fixture: { ...profile(temp), command: shim, node: process.execPath, cliEntry: peer, isolatedHome: true,
      userHooks: false, modelsDiscovery: null, approvalModes: ['plan', 'default', 'auto-edit', 'auto'],
      env: { MOCK_PERMISSION_LOG: log } },
  } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const api = async (method, route, body) => {
    const res = await h.api(method, '/api/' + route, body);
    assert.equal(res.status, 200, res.body.error);
    return res.body;
  };
  const prompt = 'Сгенерируй OpenAPI из кода нескольких сервисов и проверь спецификации #local-permission #end-turn';
  const chat = await api('POST', 'sessions', { kind: 'chat', agent: 'fixture', cwd: root, prompt });
  const route = 'sessions/' + chat.id;
  const checkTurn = async (turn, allowed) => {
    const session = await waitFor(async () => {
      const current = (await api('GET', 'state')).sessions.find(s => s.id === chat.id);
      return current.turnCount === turn && current.status === 'idle' && !current.turnClosing && current;
    }, { what: 'root turn ' + turn });
    assert.ok(session.atRoot && session.routingId && session.readOnly);
    assert.equal(session.approvalMode, session.approvalPolicy.requested === 'plan' ? 'plan' : 'default');
    assert.equal(session.workRoute.executionMode === 'plan', session.approvalMode === 'plan');
    const excluded = JSON.parse(fs.readFileSync(session.settingsPath, 'utf8')).tools.exclude;
    assert.equal(excluded.includes(shell), !allowed);
    for (const name of editors) assert.equal(excluded.includes(name), !allowed, name);
    assert.ok(excluded.includes('agent'));
    const messages = (await api('GET', route + '/messages')).filter(m => m.turn === turn);
    assert.ok(!messages.some(m => m.kind === 'permission'));
    const tool = messages.find(m => m.tool?.name === shell)?.tool;
    assert.equal(tool?.status, allowed ? 'ok' : 'error');
    assert.equal(!!tool.autoApproved, allowed);
    return session;
  };
  const first = await checkTurn(1, true);
  assert.equal(first.approvalPolicy.requested, 'auto');
  for (const [turn, approvalMode] of [[2, 'auto-edit'], [3, 'auto'], [4, 'plan'], [5, 'auto']]) {
    await api('PATCH', route, { approvalMode });
    await api('POST', route + '/messages', { text: 'Следующий шаг ' + turn + ' #local-permission #end-turn' });
    const next = await checkTurn(turn, approvalMode === 'auto');
    assert.equal(next.externalSessionId, first.externalSessionId);
  }
  const starts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(starts.length, 5);
  assert.match(starts[0].text, /run_shell_command/);
  assert.match(starts[0].text, /write_file/);
  assert.doesNotMatch(starts[1].text, /\bwrite_file\b/);
  assert.doesNotMatch(starts[0].text, /Общая папка доступна только для исследования/);
  assert.match(starts[0].text, /zone="temp"/);
  assert.notEqual(starts[0].pid, starts[1].pid);
  assert.notEqual(starts[1].pid, starts[2].pid);
});

test('a settled team and its user follow-up retain full access even before retiring the plan', { timeout: 35000 }, async t => {
  const temp = tmpDir(), root = path.join(temp, 'projects');
  fs.mkdirSync(root);
  const repo = makeRepo(path.join(root, 'sample'));
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const h = await startTestServer({ workspaces: { root, repos: [repo] }, defaultAgent: 'fixture', agents: {
    fixture: { ...profile(temp), command: shim, node: process.execPath, cliEntry: peer, isolatedHome: true,
      modelsDiscovery: null, userHooks: false, approvalModes: ['plan', 'default', 'auto-edit', 'auto'],
      env: { MOCK_PERMISSION_MODEL: 'Qwen-Demo-4' },
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } } },
  } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const api = async (method, tail, body, headers) => {
    const r = await h.api(method, '/api/' + tail, body, headers);
    assert.equal(r.status, 200, JSON.stringify(r.body.error));
    return r.body;
  };
  const chat = await api('POST', 'sessions', { kind: 'chat', agent: 'fixture', cwd: root,
    prompt: 'Распредели отчёты между агентами #end-turn' });
  const route = 'sessions/' + chat.id;
  const state = () => api('GET', 'state');
  const idle = async () => {
    const s = (await state()).sessions.find(s => s.id === chat.id);
    return s.turnCount && !s.queued && !s.turnClosing && s.status === 'idle' && s;
  };
  const first = await waitFor(idle);
  const excludes = () => JSON.parse(fs.readFileSync(first.settingsPath, 'utf8')).tools.exclude;
  assert.ok(!excludes().includes(shell));
  const ws = (await state()).workspaces.find(w => w.isGit);
  const plan = await api('POST', 'agent/submit_plan', { scopeFromNodes: true, nodes: [{ id: 'step',
    workspaceId: ws.id, access: 'write', writePaths: ['result.md'], goal: 'Prepare result #end-turn', acceptance: ['report'] }] },
    { 'x-harness-session': chat.id });
  const ended = await waitFor(async () => {
    const s = await idle();
    return s && s.orchestrationPlan?.settledAt && s.turnCount > first.turnCount && s;
  }, { what: 'coordinator received the finished plan' });
  assert.ok(ended.assignmentId && !ended.taskId && !excludes().includes(shell));
  const resume = async (before, allowed) => {
    await api('POST', route + '/messages', { text: 'Продолжи шаг ' + before + ' #local-permission #same-process #end-turn', clientMessageId: 'follow-up-' + before });
    const next = await waitFor(async () => {
      const current = (await state()).sessions.find(s => s.id === chat.id);
      if (current.status === 'error' || current.waitingFor || current.status === 'stopped') {
        assert.fail(JSON.stringify([current.turnCount, current.status, current.waitingFor, current.acpRecovery?.state]));
      }
      return current.status === 'idle' && !current.queued && !current.turnClosing && current.turnCount > before && current;
    }, { what: 'follow-up after turn ' + before });
    assert.equal(next.orchestrationPlan?.id, plan.id);
    assert.equal(next.orchestrationPlan?.revision, plan.revision);
    assert.equal(next.assignmentId, ended.assignmentId);
    assert.equal(next.externalSessionId, first.externalSessionId);
    for (const name of [shell, ...editors]) assert.equal(excludes().includes(name), !allowed, name);
    const call = (await api('GET', route + '/messages')).find(m => m.turn === next.turnCount && m.tool?.name === shell);
    assert.equal(call?.tool.status, allowed ? 'ok' : 'error');
    return next.turnCount;
  };
  const full = await resume(ended.turnCount, true);
  await api('PATCH', route, { approvalMode: 'auto-edit' });
  const limited = await resume(full, false);
  await api('PATCH', route, { approvalMode: 'auto' });
  const offer = await api('GET', route + '/plan-actions');
  assert.equal(offer.canRetire, true, JSON.stringify(offer));
  const before = limited;
  await api('POST', route + '/plan-actions', { action: 'retire', planId: plan.id, revision: plan.revision, turn: offer.turn });
  assert.equal((await idle()).turnCount, before);
  await api('POST', route + '/messages', { text: 'Проверь текущее состояние #local-permission #end-turn' });
  const resumed = await waitFor(async () => { const s = await idle(); return s && s.turnCount > before && s; });
  assert.equal(resumed.externalSessionId, first.externalSessionId);
  assert.equal(excludes().includes(shell), false);
  const call = (await api('GET', route + '/messages')).find(m => m.turn === resumed.turnCount && m.tool?.name === shell);
  assert.equal(call?.tool.status, 'ok');
  assert.equal(call?.tool.autoApproved, true);
});
