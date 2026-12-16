import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function fixture(t, { linked = false, acpEnv = {} } = {}) {
  const root = tmpDir('project-access-');
  const first = path.join(root, 'first'), other = path.join(root, 'other'), tree = path.join(root, 'tree');
  for (const dir of [first, other]) fs.mkdirSync(dir);
  if (linked) {
    // An unborn local worktree, entirely in TEMP. No checkout or commit required.
    const common = path.join(first, '.git'), child = path.join(common, 'worktrees', 'tree');
    for (const dir of [tree, child, path.join(common, 'refs'), path.join(common, 'objects')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(common, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(child, 'HEAD'), 'ref: refs/heads/child\n');
    fs.writeFileSync(path.join(child, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(child, 'gitdir'), path.join(tree, '.git') + '\n');
    fs.writeFileSync(path.join(tree, '.git'), 'gitdir: ' + child + '\n');
  }
  const shim = path.join(root, 'fixture.cmd'), entry = path.join(root, 'fixture.mjs');
  const log = path.join(root, 'starts.ndjson');
  const mock = name => JSON.stringify(pathToFileURL(path.join(CODE_ROOT, 'scripts', name)).href);
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ac'.repeat(32) + '"\n');
  fs.writeFileSync(entry, [
    'import fs from "node:fs";',
    'const settings = JSON.parse(fs.readFileSync(process.env.GIGACODE_SYSTEM_SETTINGS_PATH, "utf8"));',
    'const args = process.argv.slice(2);',
    'const row = { id:process.env.HARNESS_SESSION_ID, pid:process.pid, hooks:settings.disableAllHooks,',
    '  mode:args[args.indexOf("--approval-mode")+1], allowed:args.filter((_,i)=>args[i-1]==="--allowed-tools") };',
    'fs.appendFileSync(process.env.START_LOG, JSON.stringify(row)+"\\n");',
    'await import(args.includes("--experimental-acp") ? ' + mock('mock-acp-agent.js') + ' : ' + mock('mock-agent.js') + ');',
  ].join('\n'));
  const base = { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: entry,
    transport: 'headless', approvalMode: 'default', approvalModes: ['default', 'plan'], modelsDiscovery: null,
    userSettingsPath: path.join(root, 'empty.json'), allowedTools: ['profile-rule'], env: { START_LOG: log } };
  const h = await startTestServer({ defaultAgent: 'fixture', workspaces: { repos: [first, other] }, agents: {
    fixture: base, warm: { ...base, transport: 'acp', env: { ...base.env, ...acpEnv } }, locked: { ...base, userHooks: false },
  } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const projects = (await state()).workspaces;
  const one = projects.find(w => w.path === first), two = projects.find(w => w.path === other);
  const policy = (id, patch, headers) => h.api(patch ? 'PUT' : 'GET', '/api/projects/' + id + '/hooks', patch, headers);
  const open = async (agent = 'fixture', cwd = first, extra = {}) => {
    const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent, cwd, ...extra });
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const chat = async id => (await state()).sessions.find(s => s.id === id);
  const rows = id => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.id === id);
  const send = async (s, text = 'Привет', extra = {}) => {
    const turn = (await chat(s.id)).turnCount || 0;
    const result = await h.api('POST', '/api/sessions/' + s.id + '/messages', { text, ...extra });
    assert.equal(result.status, 200, result.body.error);
    const settled = await waitFor(async () => {
      const current = await chat(s.id);
      return current.turnCount > turn && current.status !== 'running' && !current.queued && current;
    }, { what: 'mock turn' });
    assert.notEqual(settled.status, 'error');
    return rows(s.id).at(-1);
  };
  return { h, one, two, first, other, tree, policy, open, rows, send, chat };
}

test('project access is scoped to an attached folder, validated and persisted without exporting the profile', async t => {
  const { h, one, two, policy } = await fixture(t);
  assert.equal(one.isGit, false);
  const defaults = { trusted: true, hooks: 'inherit' };
  assert.deepEqual((await policy(one.id)).body, defaults);
  for (const patch of [{}, { trusted: null }, { trusted: 'yes' }, { hooks: 'on' }, { hooks: false }, { trusted: true, allowedTools: ['*'] }]) {
    assert.equal((await policy(one.id, patch)).status, 400);
  }
  assert.equal((await policy('missing', { trusted: false })).status, 404);
  assert.equal((await policy('missing')).status, 404);
  assert.deepEqual((await policy(one.id, { hooks: 'off' })).body, { trusted: true, hooks: 'off' });
  assert.deepEqual((await policy(one.id, { trusted: false })).body, { trusted: false, hooks: 'off' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'))).prefs.agentAccessByWorkspace[one.id],
    { trusted: false, hooks: 'off' });
  assert.deepEqual((await policy(two.id)).body, defaults);
  assert.deepEqual((await policy(one.id, { trusted: true })).body, { trusted: true, hooks: 'off' });
  assert.deepEqual((await policy(one.id, { hooks: 'inherit' })).body, defaults);
});

test('headless project trust suspends only project grants and never enables profile hooks', async t => {
  const { h, one, two, first, other, policy, open, send } = await fixture(t);
  const rules = { [one.id]: ['first-rule'], [two.id]: ['other-rule'] };
  const saved = await h.api('PUT', '/api/settings', { permissions: { allowedToolsByWorkspace: rules } });
  assert.equal(saved.status, 200, saved.body.error);
  const a = await open(), b = await open('fixture', other);
  const before = await send(a);
  assert.equal(before.hooks, undefined);
  assert.deepEqual(before.allowed, ['profile-rule', 'first-rule']);
  await policy(one.id, { trusted: false });
  const paused = await send(a);
  assert.equal(paused.hooks, true);
  assert.equal(paused.mode, before.mode);
  assert.deepEqual(paused.allowed, ['profile-rule']);
  const neighbor = await send(b);
  assert.equal(neighbor.hooks, undefined);
  assert.deepEqual(neighbor.allowed, ['profile-rule', 'other-rule']);
  assert.deepEqual((await h.api('GET', '/api/settings')).body.permissions.allowedToolsByWorkspace, rules);
  await policy(one.id, { trusted: true, hooks: 'off' });
  const restored = await send(a);
  assert.equal(restored.hooks, true);
  assert.deepEqual(restored.allowed, before.allowed);
  await policy(one.id, { hooks: 'inherit' });
  assert.equal((await send(await open('locked'))).hooks, true);
  assert.equal((await send(a)).hooks, undefined);
  const plan = await send(await open('fixture', first, { approvalMode: 'plan' }));
  assert.equal(plan.mode, 'plan');
  assert.ok(!plan.allowed.includes('first-rule'));
  assert.ok(!fs.existsSync(path.join(first, '.gigacode/settings.json')));
});

test('a different workspaceId cannot bypass the actual folder policy or copy grants across projects', async t => {
  const { h, one, two, first, open, rows, chat, policy } = await fixture(t);
  await policy(one.id, { trusted: false });
  const permissions = { allowedToolsByWorkspace: { [two.id]: ['neighbor-rule'] } };
  assert.equal((await h.api('PUT', '/api/settings', { permissions })).status, 200);
  const s = await open('fixture', first, { workspaceId: two.id, prompt: 'Привет' });
  await waitFor(async () => (await chat(s.id)).turnCount && (await chat(s.id)).status === 'idle');
  const [start] = rows(s.id);
  assert.equal(start.hooks, true);
  assert.deepEqual(start.allowed, ['profile-rule']);
});

test('revoking trust invalidates a pending project grant and hides that choice on later denials', async t => {
  const { h, one, policy, open, send } = await fixture(t);
  const denial = async () => {
    const s = await open();
    await send(s, '#deny run_shell_command example test');
    const messages = (await h.api('GET', '/api/sessions/' + s.id + '/messages')).body;
    const card = messages.find(m => m.kind === 'permission').permission;
    return { s, card, offered: card.options.some(o => o.id === 'allow_project') };
  };
  const { s, card, offered } = await denial();
  assert.ok(offered);
  await policy(one.id, { trusted: false });
  const res = await h.api('POST', '/api/sessions/' + s.id + '/permission', { permissionId: card.id, optionId: 'allow_project' });
  assert.equal(res.status, 409);
  assert.equal((await denial()).offered, false);
  assert.deepEqual((await h.api('GET', '/api/settings')).body.permissions.allowedToolsByWorkspace, {});
});

test('warm ACP reloads the same session on a project hook change, keeping the other process warm', async t => {
  const { one, other, policy, open, rows, send, chat } = await fixture(t);
  const a = await open('warm'), b = await open('warm', other);
  await send(a);
  await send(b);
  const sessionId = (await chat(a.id)).externalSessionId;
  assert.ok(sessionId);
  await send(a);
  assert.equal(rows(a.id).length, 1);
  await policy(one.id, { hooks: 'off' });
  assert.equal((await chat(a.id)).warm, false);
  assert.ok((await chat(b.id)).warm);
  assert.equal((await send(a, '#hooktimeout')).hooks, true);
  assert.equal((await chat(a.id)).externalSessionId, sessionId);
  assert.equal(rows(a.id).length, 2);
  await policy(one.id, { hooks: 'off' });
  await send(a);
  assert.equal(rows(a.id).length, 2);
  await policy(one.id, { hooks: 'inherit' });
  assert.equal((await send(a)).hooks, undefined);
  assert.equal(rows(a.id).length, 3);
  assert.equal(rows(b.id).length, 1);
});

test('a linked worktree uses the repository policy even when opened by a nested cwd', async t => {
  const { one, tree, open, policy, send } = await fixture(t, { linked: true });
  const cwd = path.join(tree, 'sub');
  fs.mkdirSync(cwd);
  await policy(one.id, { trusted: false });
  const child = await open('fixture', cwd);
  assert.equal(child.workspaceId, one.id);
  assert.equal(child.worktreeKind, 'linked');
  assert.equal((await send(child)).hooks, true);
});

test('an active ACP turn can finish, its scoped token cannot grant trust and the next turn uses new settings', async t => {
  const { one, policy, open, send, chat, rows } = await fixture(t);
  const a = await open('warm');
  const pending = send(a, '#slow');
  await waitFor(async () => (await chat(a.id)).warm, { what: 'active ACP process' });
  const { env } = JSON.parse(fs.readFileSync(a.settingsPath, 'utf8')).mcpServers.harness;
  const headers = { 'x-harness-token': env.HARNESS_TOKEN, 'x-harness-session': a.id };
  assert.equal((await policy(one.id, { trusted: false })).status, 200);
  assert.equal((await policy(one.id, { trusted: true }, headers)).status, 401);
  assert.equal((await policy(one.id, undefined, headers)).status, 401);
  await pending;
  assert.equal((await chat(a.id)).status, 'idle');
  assert.equal((await send(a, '#hooktimeout')).hooks, true);
  assert.equal(rows(a.id).length, 2);
});

test('inherited hook settings are visible and handler edits reload the same ACP session', async t => {
  const { h, one, first, policy, open, rows, send, chat } = await fixture(t);
  const marker = 'private-inert-hook-argument';
  const user = path.join(path.dirname(first), 'empty.json');
  const project = path.join(first, '.gigacode', 'settings.json');
  fs.mkdirSync(path.dirname(project));
  const declaration = (event, suffix, disabled) => JSON.stringify({
    ...(disabled === undefined ? {} : { disableAllHooks: disabled }),
    hooks: { [event]: [{ hooks: [{ type: 'command', command: marker + suffix }] }] },
  });
  fs.writeFileSync(user, declaration('SessionStart', 'original'));
  fs.writeFileSync(project, declaration('UserPromptSubmit', 'original', false));
  const workspaceId = one.id;
  const catalog = async (agent, scope) => {
    const { status, body } = await h.api('GET', '/api/agents/' + agent + '/workflow-tools?' +
      new URLSearchParams({ extensions: '1', ...scope }));
    assert.equal(status, 200);
    assert.ok(!JSON.stringify(body).includes(marker));
    return body.extensions.hooks;
  };
  const expected = (hooks, state) => assert.deepEqual(hooks.map(x => [x.source, x.state]),
    [['user', state], ['project', state]]);
  const messages = async s => (await h.api('GET', '/api/sessions/' + s.id + '/messages')).body;
  const flag = async s => (await messages(s)).filter(m => m.kind === 'user').at(-1).runInfo.hooksDisabled;

  const a = await open('warm');
  const initial = { text: '#slow', clientMessageId: 'original-hook-turn' };
  const endpoint = '/api/sessions/' + a.id;
  const firstTurn = send(a, initial.text, { clientMessageId: initial.clientMessageId });
  await waitFor(async () => (await chat(a.id)).warm, { what: 'active ACP' });
  fs.writeFileSync(user, declaration('SessionStart', 'changed'));
  await firstTurn;
  const nativeId = (await chat(a.id)).externalSessionId;
  assert.equal(rows(a.id).length, 1, 'the active process completes');
  assert.equal(await flag(a), false);
  const readReceipt = async () => (await h.api('GET', endpoint + '/delivery/' + initial.clientMessageId)).body.receipt;
  const receipt = await readReceipt();
  assert.equal(receipt.state, 'completed');

  await send(a, 'Продолжай после правки пользователя');
  assert.equal(rows(a.id).length, 2, 'only a user handler change reloads ACP');
  assert.equal((await chat(a.id)).externalSessionId, nativeId);
  fs.writeFileSync(project, declaration('UserPromptSubmit', 'changed', false));
  await send(a, 'Продолжай после правки проекта');
  assert.equal(rows(a.id).length, 3, 'only a project handler change reloads ACP');
  assert.equal((await chat(a.id)).externalSessionId, nativeId);
  assert.deepEqual(await readReceipt(), receipt);
  const providerState = JSON.parse(fs.readFileSync(path.join(process.env.MOCK_AGENT_STATE_DIR, 'acp-' + nativeId + '.json'), 'utf8'));
  assert.equal(providerState.history.length, 3);
  const entries = await messages(a);
  assert.equal(entries.filter(m => m.kind === 'user').length, 3);
  assert.ok(!entries.some(m => m.text?.includes('(replay of:')));
  assert.ok(!JSON.stringify(entries).includes(marker));

  fs.writeFileSync(project, declaration('UserPromptSubmit', 'changed', true));
  await send(a);
  assert.equal(rows(a.id).length, 4);
  assert.equal(await flag(a), true);
  expected(await catalog('warm', { sessionId: a.id }), 'disabled');
  fs.writeFileSync(project, declaration('UserPromptSubmit', 'changed', false));
  await policy(workspaceId, { hooks: 'off' });
  const b = await open('fixture');
  assert.equal((await send(b)).hooks, true);
  assert.equal(await flag(b), true);
  expected(await catalog('fixture', { workspaceId }), 'disabled');
  expected(await catalog('fixture', { sessionId: b.id }), 'disabled');
  const { status, body } = await h.api('POST', '/api/agent/inspect_context',
    { include_facilities: true }, { 'x-harness-session': b.id });
  assert.equal(status, 200);
  expected(body.facilities.hooks, 'disabled');
  assert.ok(!JSON.stringify(body.facilities.hooks).includes(marker));
  await policy(workspaceId, { hooks: 'inherit', trusted: false });
  assert.equal((await send(b)).hooks, true);
  assert.equal(await flag(b), true);
  expected(await catalog('fixture', { sessionId: b.id }), 'disabled');
  await policy(workspaceId, { trusted: true });
  assert.equal((await send(b)).hooks, undefined);
  assert.equal(await flag(b), false);
  expected(await catalog('fixture', { sessionId: b.id }), 'configured');
  fs.writeFileSync(user, declaration('SessionStart', 'changed', true));
  fs.writeFileSync(project, declaration('UserPromptSubmit', 'changed'));
  assert.equal((await send(b)).hooks, undefined, 'the CLI inherits the setting directly');
  assert.equal(await flag(b), true);
  expected(await catalog('fixture', { sessionId: b.id }), 'disabled');
  fs.writeFileSync(project, declaration('UserPromptSubmit', 'changed', false));
  const locked = await open('locked');
  assert.equal((await send(locked)).hooks, true);
  expected(await catalog('locked', { sessionId: locked.id }), 'disabled');
});

test('a hook edit cannot send the next ACP prompt on stale settings or discard a session that cannot load', async t => {
  const { h, first, open, rows, send, chat } = await fixture(t, { acpEnv: { MOCK_ACP_NO_LOAD: '1' } });
  const user = path.join(path.dirname(first), 'empty.json');
  const session = await open('warm');
  const { pid } = await send(session);
  const { externalSessionId } = await chat(session.id);
  const base = '/api/sessions/' + session.id;
  const id = 'hook-reload-without-session-load';
  fs.writeFileSync(user, JSON.stringify({ hooks: { SessionStart: [{ command: 'inert-hook-edit' }] } }));
  const result = await h.api('POST', base + '/messages', { text: 'Новый запрос', clientMessageId: id });
  assert.equal(result.status, 200);
  const current = await waitFor(async () => {
    const state = await chat(session.id);
    return state.status === 'error' && state;
  }, { what: 'unsupported exact ACP reload' });
  assert.equal(current.externalSessionId, externalSessionId);
  assert.equal(current.acpConnection.pid, pid);
  assert.equal(rows(session.id).length, 1);
  const { body: { receipt } } = await h.api('GET', base + '/delivery/' + id);
  assert.equal(receipt.state, 'queued');
  const messages = (await h.api('GET', base + '/messages')).body;
  assert.ok(messages.some(m => m.kind === 'error' && /сессия не поддерживает загрузку/.test(m.text)));
});
