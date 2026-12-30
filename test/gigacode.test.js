// GigaCode launcher: shim resolution + identity guard, exact argv, exact settings.json, fail-fast before a worktree.
// A fake install (gigacode.cmd + lib/cli-entry.js = scripts/mock-agent.js) lives under a Cyrillic path with spaces.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CODE_ROOT } from '../server/config.js';
import { ROOT_EDITORS, installedCommandPaths, rootNativeTools } from '../server/launchers.js';
import { shimIdentity, resolveGigacode, parseShim, parseShShim, agentMcpServersFor, roleMcpExclusions, canRequestMcp, cliReadsMcpFile, gigacodeCommand, launchers, runMcpNames, sessionSettings, startupNote } from '../server/launchers.js';
import { resolveShell } from '../server/config.js';
import { SUBAGENT_CONTEXT, DELEGATION, TEMP_FILES, WORKTREE_RULE } from '../server/orchestration.js';
import { GIGA_PLAN_ROLES, SKILLS } from '../server/agent-instructions.js';
import { TEST_POLICY_HINT } from '../server/check-policy.js';
import { startTestServer, makeRepo, tmpDir, rmrf, gitIn, waitFor, waitPidGone } from './helpers.js';

const IDENTITY = 'ab'.repeat(32);

test('startup progress omits the ACP deprecation notice and preserves a real warning without ANSI', () => {
  const deprecated = '\x1b[33m⚠ Warning: --experimental-acp is deprecated and will be removed in a future release. Please use --acp.\x1b[0m';
  assert.equal(startupNote(deprecated), null);
  assert.equal(startupNote('\x1b[31mMCP connection timed out\x1b[0m\r\n' + deprecated), 'MCP connection timed out');
  assert.equal(startupNote(deprecated + '\nError: unknown argument --experimental-acp'), 'Error: unknown argument --experimental-acp');
});
const root = tmpDir();
// the real layout (docs/GIGACODE-FACTS.md): ROOT\bin\gigacode.cmd, ROOT\runtime\node\node.exe, ROOT\lib\cli-entry.js
const ROOT = path.join(root, 'Program Files тест', '.gigacode');
const bin = path.join(ROOT, 'bin');
const shim = path.join(bin, 'gigacode.cmd');
const bundledNode = path.join(ROOT, 'runtime', 'node', process.platform === 'win32' ? 'node.exe' : 'node');
const bundledEntry = path.join(ROOT, 'lib', 'cli-entry.js');
const entry = path.join(root, 'cli', 'cli-entry.js'); // runnable copy of the mock agent for the e2e (explicit pair)
const badShim = path.join(bin, 'no-identity.cmd');
const argvFile = path.join(root, 'argv.jsonl');
const shimText = (identity) => [
  '@echo off',
  'setlocal',
  'set "ROOT=%~dp0.."',
  ...(identity ? [`set "GIGACODE_PACKAGE_IDENTITY=${identity}"`] : []),
  'set "GIGACODE_PACKAGE_LAUNCHER=%~f0"',
  '"%ROOT%\\runtime\\node\\node.exe" --max-old-space-size=6144 "%ROOT%\\lib\\cli-entry.js" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n');
const MODES = ['plan', 'default', 'auto-edit', 'auto'];
const giga = (command, extra = {}) => ({
  launcher: 'gigacode', label: 'GigaCode (fake)', command, node: null, cliEntry: null, nodeArgs: ['--max-old-space-size=6144'],
  approvalMode: 'auto', approvalModes: MODES, settingsEnv: 'GIGACODE_SYSTEM_SETTINGS_PATH', firstEventTimeoutMs: 15000,
  settings: { agents: { modelGrades: {}, allowedGrades: [] }, chatRecording: true, permissions: { allow: ['everything'] } },
  ...extra,
});

test('a task reviewer can run checks, but has no native editors for the reviewed snapshot or external scratch files', () => {
  const agentCfg = giga('unused', { transport: 'acp' });
  const reviewer = { role: 'reviewer', parentId: 'owner', reviewAttempt: 'attempt', fullReview: true,
    workspaceFence: true, approvalMode: 'auto', readOnly: false };
  assert.deepEqual(rootNativeTools(reviewer, agentCfg), ['run_shell_command']);
  const settings = sessionSettings({ session: reviewer, agentCfg, rootShell: true, rootEditors: [...ROOT_EDITORS],
    harnessMcp: { command: 'node' }, agentMcpServers: {} });
  for (const name of ROOT_EDITORS) assert.ok(settings.tools.exclude.includes(name));
  assert.ok(!settings.tools.exclude.includes('run_shell_command'));
  assert.deepEqual(rootNativeTools(reviewer, { ...agentCfg, settings: { tools: { exclude: ['run_shell_command'] } } }), []);
  const writer = { role: 'coordinator', fullProjectLead: true, workRoute: { executionMode: 'team' }, approvalMode: 'auto' };
  assert.ok(rootNativeTools(writer, agentCfg).includes('edit'));
});

let h;
let repo;
before(async () => {
  for (const p of [bundledNode, bundledEntry]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'placeholder');
  }
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  // the fake cli-entry.js runs the real mock (which imports ../mcp/harness-mcp.js relative to itself)
  fs.writeFileSync(entry, `import ${JSON.stringify(pathToFileURL(path.join(CODE_ROOT, 'scripts', 'mock-agent.js')).href)};
`);
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(shim, shimText(IDENTITY));
  fs.writeFileSync(badShim, shimText(null));
  repo = makeRepo(path.join(root, 'репо'));
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  h = await startTestServer({
    agents: {
      giga: giga(shim, { node: process.execPath, cliEntry: entry, autoSandbox: 'workspace' }), gigabad: giga(badShim),
      // live thinking turned on in the config (off by default until verified on the target)
      gigapartial: giga(shim, { node: process.execPath, cliEntry: entry, partialMessagesFlag: '--include-partial-messages' }),
    },
    integrations: { tasks: { enabled: true, server: 'nope', tools: { find: 'x' } } },
  });
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await h.close();
  rmrf(root);
});

const runs = () => fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const state = async () => (await h.api('GET', '/api/state')).body;

test('Windows per-user installer uses the selected package for launch and commands, including after an update', async () => {
  const local = path.join(root, 'Данные пользователя');
  const install = path.join(local, 'Programs', 'gigacode-cli');
  const outer = path.join(install, 'bin', 'gigacode.cmd');
  const pointer = path.join(install, 'current-version.txt');
  fs.mkdirSync(path.dirname(outer), { recursive: true });
  fs.writeFileSync(outer, [
    '@echo off',
    'set "GIGACODE_CLI_ROOT=%LOCALAPPDATA%\\Programs\\gigacode-cli"',
    'set /p GIGACODE_CLI_VERSION=<"%GIGACODE_CLI_ROOT%\\current-version.txt"',
    'call "%GIGACODE_CLI_ROOT%\\%GIGACODE_CLI_VERSION%\\bin\\gigacode.cmd" %*',
  ].join('\r\n'));
  const cfg = giga(outer);
  for (const [version, command, identity] of [['26.11.141', 'first', IDENTITY], ['27.1.1', 'second', 'cd'.repeat(32)]]) {
    const base = path.join(install, version);
    const launcher = path.join(base, 'bin', 'gigacode.cmd');
    const node = path.join(base, 'runtime', 'node', 'node.exe');
    const js = path.join(base, 'lib', 'cli-entry.js');
    const bundle = path.join(base, 'lib', 'chunks', 'commands.js');
    for (const file of [launcher, node, js, bundle]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(launcher, shimText(identity));
    fs.writeFileSync(node, 'do not execute');
    fs.writeFileSync(js, 'throw Error("do not run")');
    fs.writeFileSync(bundle, 'const root={name:"delta",kind:1,subCommands:[{name:"' + command + '"}]}');
    fs.writeFileSync(pointer, version + '\r\n');
    const resolved = resolveGigacode(cfg);
    assert.deepEqual(resolved, { file: node, args: ['--max-old-space-size=6144', js],
      env: { GIGACODE_PACKAGE_IDENTITY: identity, GIGACODE_PACKAGE_LAUNCHER: launcher } });
    assert.deepEqual(await installedCommandPaths(cfg), ['delta ' + command]);
  }
  if (!fs.existsSync('C:/Program Files/.gigacode/bin/gigacode.cmd')) {
    assert.equal(gigacodeCommand({}, 'win32', { PATH: '', LOCALAPPDATA: local }).command, outer);
  }
  for (const value of ['../26.11.141', '..\\26.11.141', '27.1.1\n26.11.141', 'unrelated', '']) {
    fs.writeFileSync(pointer, value);
    assert.throws(() => resolveGigacode(cfg), /current-version\.txt/);
    assert.deepEqual(await installedCommandPaths(cfg), []);
  }
  fs.writeFileSync(pointer, '27.1.2');
  assert.throws(() => resolveGigacode(cfg), /27\.1\.2/);
  fs.unlinkSync(pointer);
  assert.throws(() => resolveGigacode(cfg), /current-version\.txt/);
});

test('shim parsing: ROOT=%~dp0.. resolves to the bundled node + cli-entry next to bin; identity; explicit pair wins', () => {
  assert.equal(shimIdentity(shimText(IDENTITY)), IDENTITY);
  assert.equal(shimIdentity(shimText(null)), null);
  assert.deepEqual(parseShim(shim, shimText(IDENTITY)), { node: path.resolve(ROOT, 'runtime', 'node', 'node.exe'), entry: bundledEntry });
  const env = { GIGACODE_PACKAGE_IDENTITY: IDENTITY, GIGACODE_PACKAGE_LAUNCHER: shim };
  if (process.platform === 'win32') {
    assert.deepEqual(resolveGigacode(giga(shim)), { file: bundledNode, args: ['--max-old-space-size=6144', bundledEntry], env });
  }
  // a shim without ROOT/call line: <shimDir>/../runtime + <shimDir>/../lib
  const plain = path.join(bin, 'plain.cmd');
  fs.writeFileSync(plain, `@echo off\r\nset "GIGACODE_PACKAGE_IDENTITY=${IDENTITY}"\r\n`);
  assert.deepEqual(resolveGigacode(giga(plain)).args, ['--max-old-space-size=6144', bundledEntry]);
  assert.equal(resolveGigacode(giga(plain)).file, bundledNode);
  assert.deepEqual(resolveGigacode(giga(shim, { node: process.execPath, cliEntry: entry })), { file: process.execPath, args: ['--max-old-space-size=6144', entry], env });

  assert.throws(() => resolveGigacode(giga(badShim)), /нет GIGACODE_PACKAGE_IDENTITY/);
  assert.throws(() => resolveGigacode(giga(path.join(bin, 'missing.cmd'))), /Лаунчер GigaCode не найден/);
  assert.throws(() => resolveGigacode(giga(shim, { node: process.execPath })), /задаются вместе/);
  assert.throws(() => resolveGigacode(giga(shim, { node: process.execPath, cliEntry: path.join(bin, 'nope.js') })), /cliEntry не существует/);
  // no bundled runtime anywhere: a clear error, never the system node
  const lonely = path.join(root, 'elsewhere', 'bin', 'gigacode.cmd');
  fs.mkdirSync(path.dirname(lonely), { recursive: true });
  fs.writeFileSync(lonely, shimText(IDENTITY));
  assert.throws(() => resolveGigacode(giga(lonely)), /встроенные в GigaCode node и cli-entry\.js/);
});

test('exact argv on new and resumed turns; settings.json without permissions; identity env', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'giga', cwd: repo, prompt: 'hello' })).body;
  assert.ok(s.id, JSON.stringify(s));
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id && x.status === 'idle' && x.externalSessionId), { what: 'turn 1' });
  const ext = (await state()).sessions.find((x) => x.id === s.id).externalSessionId;
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'again' });
  await waitFor(async () => (await h.api('GET', `/api/sessions/${s.id}/messages`)).body.some((m) => m.kind === 'assistant' && m.text.includes(`resumed ${ext}, turn 2`)), { what: 'turn 2' });

  const [first, second] = runs().filter((r) => r.env.HARNESS_SESSION_ID === s.id);
  // The provider can receive a new attachment through a tool reply on either turn.
  const sent = path.join(h.dataDir, 'runs', s.id, 'sent');
  const tail = ['--approval-mode', 'auto', '--output-format', 'stream-json', '--include-directories', sent];
  assert.deepEqual(fs.readdirSync(sent), [], 'no uploads have been sent to this chat');
  // orchestration.subagents "harness" (default): the sub-agent context block leads the first prompt of a CLI session
  const prompt = [TEST_POLICY_HINT, SUBAGENT_CONTEXT, DELEGATION, TEMP_FILES, WORKTREE_RULE, SKILLS, GIGA_PLAN_ROLES, 'hello'].join('\n\n');
  assert.deepEqual(first.argv, ['--max-old-space-size=6144', entry, '-p', prompt, ...tail]);
  assert.deepEqual(second.argv, ['--max-old-space-size=6144', entry, '--resume', ext, '-p', 'again\n\n[harness] ' + SKILLS, ...tail]);
  assert.deepEqual(first.env, {
    GIGACODE_PACKAGE_IDENTITY: IDENTITY,
    GIGACODE_PACKAGE_LAUNCHER: shim,
    GIGACODE_SYSTEM_SETTINGS_PATH: s.settingsPath,
    HARNESS_SESSION_ID: s.id,
  });
  assert.equal(second.env.GIGACODE_SYSTEM_SETTINGS_PATH, s.settingsPath, 'same settings path on resume');

  const settings = JSON.parse(fs.readFileSync(s.settingsPath, 'utf8'));
  const token = settings.mcpServers.harness.env.HARNESS_TOKEN;
  assert.notEqual(token, h.srv.token);
  const credentials = { 'x-harness-token': token, 'x-harness-session': s.id };
  assert.equal((await h.api('POST', '/api/agent/whoami', {}, credentials)).status, 401, 'settled attempt is revoked');
  assert.equal((await h.api('GET', '/api/settings', undefined, credentials)).status, 401);
  assert.equal((await h.api('GET', '/api/agent/tools', undefined, credentials)).status, 401);
  assert.deepEqual(settings, {
    tools: { exclude: ['agent', 'fork'], sandbox: 'workspace' },
    chatRecording: true,
    mcp: { excluded: ['java-lsp', 'mock-tracker'] },
    mcpServers: {
      harness: {
        command: process.execPath,
        args: [path.join(CODE_ROOT, 'mcp', 'harness-mcp.js')],
        env: { HARNESS_URL: h.srv.url, HARNESS_TOKEN: settings.mcpServers.harness.env.HARNESS_TOKEN, HARNESS_SESSION_ID: s.id, HARNESS_SERVER_JSON: path.join(h.dataDir, 'server.json') },
        timeout: 3600000,
      },
    },
  });
  assert.ok(!('permissions' in settings));
  const tokens = (await state()).sessions.find((x) => x.id === s.id);
  assert.deepEqual([tokens.tokensIn, tokens.tokensOut], [20, 10]);

  assert.equal((await h.api('PATCH', `/api/sessions/${s.id}`, { approvalMode: 'yolo' })).status, 400);
  assert.equal((await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'giga', cwd: repo, approvalMode: 'yolo' })).status, 400);
  await h.api('DELETE', `/api/sessions/${s.id}`);
  assert.equal(fs.existsSync(s.settingsPath), false, 'settings removed with the session');
});

test('a CLI that rejects --include-partial-messages: remembered, the same turn runs again without it', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'gigapartial', cwd: repo, prompt: '#nopartial привет' })).body;
  await waitFor(async () => (await h.api('GET', `/api/sessions/${s.id}/messages`)).body.some((m) => m.kind === 'assistant'), { what: 'answer after the retry' });
  const msgs = (await h.api('GET', `/api/sessions/${s.id}/messages`)).body;
  assert.ok(msgs.some((m) => m.kind === 'system' && m.text.includes('--include-partial-messages')), 'says why it retried');
  assert.ok(!msgs.some((m) => m.kind === 'error'), 'no error left behind');
  const mine = runs().filter((r) => r.env.HARNESS_SESSION_ID === s.id);
  assert.deepEqual(mine.map((r) => r.argv.includes('--include-partial-messages')), [true, false]);
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'idle', { what: 'idle' });
  await h.api('DELETE', `/api/sessions/${s.id}`);
});

test('a broken launcher fails before any worktree or session is created', async () => {
  const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
  const t = (await h.api('POST', '/api/tasks', { title: 'X', workspaceId: ws.id })).body;
  const before = gitIn(repo, 'worktree', 'list');
  const sessionsBefore = (await state()).sessions.length;
  const r = await h.api('POST', `/api/tasks/${t.id}/start`, { agent: 'gigabad' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /GIGACODE_PACKAGE_IDENTITY/);
  assert.equal(gitIn(repo, 'worktree', 'list'), before);
  assert.equal((await state()).sessions.length, sessionsBefore);
  assert.equal(gitIn(repo, 'branch', '--list', `feature/${t.id}`), '');
});

test('interactive terminal of an agent types its resolved CLI; state has defaultAgent; sync failure becomes tasksProblem', async (t) => {
  const st = await state();
  assert.equal(st.defaultAgent, 'mock');
  assert.equal((await h.api('POST', '/api/tasks/sync')).status, 404);
  assert.match((await state()).integrations.tasksProblem.error, /не настроен/);

  const res = await h.api('POST', '/api/sessions', { kind: 'terminal', agent: 'giga', cwd: os.tmpdir() }); // the PTY host can hold its cwd briefly after kill
  if (res.status === 501) return t.skip(res.body.error);
  assert.ok(res.body.command.includes('cli-entry.js'), res.body.command);
  // A directory such as "test-profile" can be part of a quoted path.
  assert.doesNotMatch(res.body.command, /(?:^|\s)['"]?(?:-p|--prompt)['"]?(?:\s|=|$)/, res.body.command);
  await h.api('DELETE', `/api/sessions/${res.body.id}`);
  await waitPidGone(res.body.pid);
});

test('agent info: launcher resolution (identity as a boolean only) and what the CLI reported at init', async () => {
  const info = (await h.api('GET', '/api/agents/giga/info')).body;
  assert.deepEqual(info.resolved, { ok: true, found: true, command: shim, node: process.execPath, entry, identity: true });
  assert.ok(!JSON.stringify(info).includes(IDENTITY), 'the identity value is never returned');
  assert.equal(info.auth, 'ok');
  const { at, auth, ...seen } = info.seen;
  assert.ok(at > 0);
  assert.deepEqual(seen, {
    models: ['Qwen-Demo-4'], // the mock reports the first id of its fixture catalogue
    slashCommands: ['clear', 'full-task'],
    mcpServers: [{ name: 'harness', status: 'connected' }],
    agents: ['general-purpose'],
    version: 'mock-1.0',
  });
  const bad = (await h.api('GET', '/api/agents/gigabad/info')).body;
  assert.deepEqual([bad.resolved.ok, bad.resolved.identity, bad.seen], [false, false, null]);
  assert.match(bad.resolved.error, /GIGACODE_PACKAGE_IDENTITY/);
  assert.equal((await h.api('GET', '/api/agents/nope/info')).status, 404);
});

test('cross-platform: auto shell and gigacode command, sh shim parsing, direct POSIX launcher', () => {
  assert.equal(resolveShell(null, 'win32').command, 'powershell.exe');
  assert.match(resolveShell(null, 'win32').args.at(-1), /UTF8/);
  assert.deepEqual(resolveShell(null, 'linux', { SHELL: '/bin/zsh' }), { command: '/bin/zsh', args: ['-l'], reason: 'auto: $SHELL as a login shell' });
  assert.equal(resolveShell({ command: 'powershell.exe', args: [] }, 'linux', { SHELL: '/bin/bash' }).command, '/bin/bash', 'a Windows shell setting means auto elsewhere');
  assert.deepEqual(resolveShell({ command: 'fish', args: ['-i'] }, 'linux', {}), { command: 'fish', args: ['-i'], reason: 'configured' });

  const pathDir = path.join(root, 'путь bin');
  fs.mkdirSync(pathDir, { recursive: true });
  for (const n of ['gigacode', 'gigacode.cmd']) fs.writeFileSync(path.join(pathDir, n), '#!/bin/sh\n');
  const auto = gigacodeCommand({ command: null }, 'linux', { PATH: pathDir });
  assert.deepEqual([auto.command.startsWith(pathDir), auto.reason], [true, 'auto: gigacode on PATH']);
  assert.deepEqual(gigacodeCommand({ command: shim }), { command: shim, reason: 'configured' });

  const shRoot = path.join(root, 'linux install');
  const shShim = path.join(shRoot, 'bin', 'gigacode');
  const sh = ['#!/bin/sh', 'ROOT="$(cd "$(dirname "$0")/.." && pwd)"', `export GIGACODE_PACKAGE_IDENTITY=${IDENTITY}`, 'exec "$ROOT/runtime/node/bin/node" --max-old-space-size=6144 "$ROOT/lib/cli-entry.js" "$@"', ''].join('\n');
  assert.equal(shimIdentity(sh), IDENTITY);
  assert.deepEqual(parseShShim(shShim, sh), { node: path.join(shRoot, 'runtime', 'node', 'bin', 'node'), entry: path.join(shRoot, 'lib', 'cli-entry.js') });
});

test('POSIX: an executable launcher runs as is; a non-executable sh shim falls back to its node + cli-entry', { skip: process.platform === 'win32' && 'POSIX-only launcher resolution' }, () => {
  const shRoot = path.join(root, 'posix install');
  const exe = path.join(shRoot, 'bin', 'gigacode');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  for (const p of [path.join(shRoot, 'runtime', 'node', 'bin', 'node'), path.join(shRoot, 'lib', 'cli-entry.js')]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'placeholder');
  }
  fs.writeFileSync(exe, ['#!/bin/sh', 'ROOT="$(cd "$(dirname "$0")/.." && pwd)"', `export GIGACODE_PACKAGE_IDENTITY=${IDENTITY}`, 'exec "$ROOT/runtime/node/bin/node" "$ROOT/lib/cli-entry.js" "$@"', ''].join('\n'));
  fs.chmodSync(exe, 0o755);
  assert.deepEqual(resolveGigacode(giga(exe)), { file: exe, args: [], env: {} });
  fs.chmodSync(exe, 0o644);
  assert.deepEqual(resolveGigacode(giga(exe)), {
    file: path.join(shRoot, 'runtime', 'node', 'bin', 'node'),
    args: ['--max-old-space-size=6144', path.join(shRoot, 'lib', 'cli-entry.js')],
    env: { GIGACODE_PACKAGE_IDENTITY: IDENTITY, GIGACODE_PACKAGE_LAUNCHER: exe },
  });
});

test('settings: agents.<id>.command / node / cliEntry are validated, saved and the new resolution is returned', async () => {
  const put = (agent) => h.api('PUT', '/api/settings', { agents: { giga: agent } });
  assert.equal((await put({ command: 42 })).status, 400);
  assert.equal((await put({ node: process.execPath, cliEntry: null })).status, 400, 'both or neither');
  const r = await put({ command: shim, node: null, cliEntry: null });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const view = r.body.agents.giga;
  assert.deepEqual([view.command, view.node, view.cliEntry], [shim, null, null]);
  if (process.platform === 'win32') assert.deepEqual([view.resolved.node, view.resolved.entry], [bundledNode, bundledEntry], 'the shim\'s bundled pair');
  assert.deepEqual((await h.api('GET', '/api/agents/giga/info')).body.resolved, view.resolved);
  assert.ok(!JSON.stringify(r.body).includes(IDENTITY));
  const back = await put({ node: process.execPath, cliEntry: entry });
  assert.deepEqual([back.body.agents.giga.resolved.node, back.body.agents.giga.resolved.entry], [process.execPath, entry]);
});

test('approval modes: auto -> auto-edit for headless GigaCode; autoSandbox keeps auto and enables the sandbox in the run settings', () => {
  const gl = launchers.gigacode;
  const modeOf = (agentCfg, approvalMode = 'auto') => {
    const args = gl.buildArgs({ prompt: 'x', session: { approvalMode, includeDirs: [] }, agentCfg });
    return args[args.indexOf('--approval-mode') + 1];
  };
  assert.equal(modeOf({}), 'auto-edit', 'gigacode default: no sandbox (it slowed runs down), auto is mapped');
  assert.equal(modeOf({ autoSandbox: 'workspace' }), 'auto', 'opt-in sandbox keeps auto');
  assert.equal(modeOf({}, 'plan'), 'plan');
  assert.equal(modeOf({ autoSandbox: null, approvalModeMap: {} }), 'auto', 'an explicit empty map disables the mapping');
  assert.equal(gl.effectiveMode({ session: { approvalMode: 'auto' }, agentCfg: { autoSandbox: null } }), 'auto-edit');
  const acp = gl.acpArgs({ session: { approvalMode: 'auto', includeDirs: [] }, agentCfg: { autoSandbox: null } });
  assert.equal(acp[acp.indexOf('--approval-mode') + 1], 'auto-edit');
  assert.equal(acp[0], '--experimental-acp', 'plain ACP by default: a literal --acp is a Desktop launch in GigaCode 26.11');
  assert.equal(gl.acpArgs({ session: { includeDirs: [] }, agentCfg: { acpFlag: '--acp' } })[0], '--acp', 'agents.<id>.acpFlag picks another one');
  // the default allow-list: auto-edit/default turns, not plan (and not auto under the sandbox); grants are merged
  const allowed = (agentCfg, approvalMode, session = {}) => {
    const args = gl.buildArgs({ prompt: 'x', session: { approvalMode, includeDirs: [], ...session }, agentCfg });
    return args.flatMap((a, i) => (a === '--allowed-tools' ? [args[i + 1]] : []));
  };
  assert.ok(allowed({ autoSandbox: null }, 'auto').includes('run_shell_command(git)'), 'auto mapped to auto-edit gets the list');
  assert.ok(allowed({}, 'default').includes('run_shell_command(mvn)'));
  assert.deepEqual(allowed({}, 'plan'), []);
  assert.ok(allowed({}, 'auto').includes('run_shell_command(git)'), 'default auto (mapped) gets the list');
  assert.deepEqual(allowed({ autoSandbox: 'workspace' }, 'auto'), []);
  assert.equal(allowed({}, 'default', { allowedTools: ['run_shell_command(git)', 'run_shell_command(kubectl)'] }).filter((x) => x === 'run_shell_command(git)').length, 1, 'deduplicated');
  assert.ok(allowed({}, 'plan', { grantsOnce: ['write_file'] }).includes('write_file'), 'a grant also in plan');
  const harnessMcp = { command: 'node', args: [], env: {} };
  const reads = ['whoami', 'inspect_context', 'plan_status'].map(name => 'mcp__harness__' + name);
  const full = { launcher: 'gigacode', autoSandbox: null, userSettingsPath: path.join(root, 'missing-harness-test-profile.json') };
  const session = { kind: 'chat', approvalMode: 'auto', role: 'solo', includeDirs: [] };
  const checkReads = (profile, chat = session) => gl.buildArgs({ prompt: 'test', session: chat, agentCfg: profile, harnessMcp })
    .filter(value => value.startsWith('mcp__harness__'));
  assert.deepEqual(checkReads(full), reads);
  assert.deepEqual(checkReads({ ...full, allowedTools: [] }), []);
  assert.deepEqual(checkReads({ ...full, settings: { permissions: { ask: ['mcp__harness__whoami'] } } }), reads.slice(1));
  assert.deepEqual(checkReads({ ...full, settings: { tools: { exclude: ['mcp__harness__*'] } } }), []);
  for (const patch of [{ approvalMode: 'auto-edit' }, { approvalMode: 'default' }, { readOnly: true },
    { workspaceFence: true }, { parentId: 'owner' }, { workflowVerifier: {} }]) assert.deepEqual(checkReads(full, { ...session, ...patch }), []);
  assert.deepEqual(sessionSettings({ agentCfg: { autoSandbox: 'workspace-offline', settings: {} }, harnessMcp, agentMcpServers: {} }).tools, { sandbox: 'workspace-offline' });
  assert.equal(sessionSettings({ agentCfg: { settings: {} }, harnessMcp, agentMcpServers: {} }).tools, undefined);
});

test('agent info: identity found + its source shim, never the value; effectiveApprovalMode on the session', async () => {
  const info = (await h.api('GET', '/api/agents/giga/info')).body;
  assert.deepEqual(info.identity, { found: true, source: shim });
  assert.deepEqual((await h.api('GET', '/api/agents/gigabad/info')).body.identity, { found: false, source: null });
  const created = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'giga', cwd: repo, approvalMode: 'auto', prompt: 'mode?' })).body;
  const s = await waitFor(async () => {
    const x = (await state()).sessions.find(y => y.id === created.id);
    return x?.turnCount === 1 && x.status === 'idle' && !x.turnClosing && x.externalSessionId && x;
  }, { what: 'completed first GigaCode turn' });
  assert.deepEqual([s.approvalMode, s.effectiveApprovalMode], ['auto', 'auto'], 'auto under the workspace sandbox');
  const user = (await h.api('GET', `/api/sessions/${created.id}/messages`)).body.find((m) => m.kind === 'user');
  assert.deepEqual([user.runInfo.cliMode, user.runInfo.sandbox, user.runInfo.transport, user.runInfo.allowedTools], ['auto', 'workspace', 'headless', []]);
});

test('sub-agents through the harness: the CLI own agent tool is excluded in the run settings, its own exclusions kept', () => {
  const harnessMcp = { command: 'node', args: [], env: {} };
  const run = (agentCfg, noBuiltinAgent) => sessionSettings({ agentCfg: { settings: {}, ...agentCfg }, harnessMcp, agentMcpServers: {}, noBuiltinAgent });
  assert.deepEqual(run({}, true).tools, { exclude: ['agent', 'fork'] });
  assert.equal(run({}, false).tools, undefined, 'built-in sub-agents allowed: nothing excluded');
  assert.deepEqual(run({ settings: { tools: { exclude: ['web_fetch'], approvalMode: 'x' } } }, true).tools, { exclude: ['web_fetch', 'agent', 'fork'], approvalMode: 'x' });
  assert.deepEqual(run({ autoSandbox: 'workspace' }, true).tools, { exclude: ['agent', 'fork'], sandbox: 'workspace' }, 'the sandbox keeps the exclusion');
  assert.deepEqual(run({ toolsExcludeKey: 'excludeTools' }, true).excludeTools, ['agent', 'fork']);
});

test('mcpExclude goes into the run settings under the configured key only', () => {
  const harnessMcp = { command: 'node', args: [], env: {} };
  const noUserFile = path.join(os.tmpdir(), 'нет-такого-settings.json');
  const settings = (agentCfg) => sessionSettings({ agentCfg: { settings: {}, userSettingsPath: noUserFile, ...agentCfg }, harnessMcp, agentMcpServers: {} });
  // the key GigaCode really reads (seen on the target 2026-11-25): a top-level excludeMCPServers was ignored
  const defaults = settings({ mcpExclude: ['java-lsp', 'harness'] });
  assert.deepEqual([defaults.excludeMCPServers, defaults.mcp], [undefined, { excluded: ['java-lsp'] }], 'never the harness server');
  // an old config naming the ignored key explicitly still excludes: under mcp.excluded
  const old = settings({ mcpExclude: ['java-lsp'], mcpExcludeKey: 'excludeMCPServers' });
  assert.deepEqual([old.excludeMCPServers, old.mcp], [undefined, { excluded: ['java-lsp'] }]);
  const custom = settings({ mcpExclude: ['java-lsp'], mcpExcludeKey: 'tools.excluded' });
  assert.deepEqual([custom.mcp, custom.tools], [undefined, { excluded: ['java-lsp'] }]);
  assert.equal(settings({}).mcp, undefined);
  // the user's own mcp block in agents.<id>.settings stays, the list joins it
  assert.deepEqual(sessionSettings({ agentCfg: { settings: { mcp: { allowed: ['a'] } }, mcpExclude: ['b'], userSettingsPath: noUserFile }, harnessMcp, agentMcpServers: {} }).mcp, { allowed: ['a'], excluded: ['b'] });
  // the run file's list REPLACES the person's mcp.excluded: what they switched off globally stays off in harness runs
  const userFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'user-settings-')), 'settings.json');
  fs.writeFileSync(userFile, JSON.stringify({ mcp: { excluded: ['java-lsp', 'harness'] }, excludeMCPServers: ['old'] }));
  assert.deepEqual(settings({ mcpExclude: ['sbertrack'], userSettingsPath: userFile }).mcp, { excluded: ['sbertrack', 'java-lsp', 'old'] });
  assert.equal(settings({ userSettingsPath: userFile }).mcp, undefined, 'nothing of its own: the user file applies as it is');
});

test('--model goes without the /models context suffix (GigaCode rejects «X-262k» at start), headless and ACP', () => {
  const g = launchers.gigacode;
  const modelOf = (args) => args[args.indexOf('--model') + 1];
  const session = { model: 'DeepSeek-V4.1-Flash-1017-262k' };
  assert.equal(modelOf(g.buildArgs({ prompt: 'x', session, agentCfg: {} })), 'DeepSeek-V4.1-Flash-1017');
  assert.ok(!g.acpArgs({ session, agentCfg: {} }).includes('--model'));
  assert.equal(modelOf(g.acpArgs({ session, agentCfg: {}, acpModel: session.model })), 'DeepSeek-V4.1-Flash-1017');
  assert.equal(modelOf(g.buildArgs({ prompt: 'x', session: { model: 'GigaChat-3-Demo' }, agentCfg: {} })), 'GigaChat-3-Demo', 'an id without a suffix is kept');
});

test('native parallel limits reach GigaCode without leaking the Harness grade table', () => {
  const file = path.join(root, 'limits-settings.json');
  const limits = { maxParallelAgents: 3, maxParallelAgentsByModel: { 'Demo-1': 1 } };
  launchers.gigacode.prepare({ settingsPath: file, agentCfg: { launcher: 'gigacode', settings: { agents: {
    ...limits, allowedGrades: ['review'], modelGrades: { review: 'Demo-1' }, modelGradeFallbacks: { review: ['Demo-2'] },
  } } }, harnessMcp: { command: 'node', args: [] }, agentMcpServers: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).agents, limits);
});

test('model grades stay in the harness configuration and do not go into the GigaCode run settings', () => {
  const file = path.join(root, 'grades-settings.json');
  launchers.gigacode.prepare({ settingsPath: file, agentCfg: { settings: { agents: { modelGrades: { review: 'GLM-5.3-Flash', strong: 'GigaChat-3-Demo' }, allowedGrades: ['review'] } } }, harnessMcp: { command: 'node', args: [] }, agentMcpServers: {} });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).agents, undefined);
});

test('GigaCode runs on the person\'s own home (its sign-in lives there); a folder per run only with isolatedHome', () => {
  const ctx = (agentCfg) => ({ agentCfg: { settingsEnv: 'GIGACODE_SYSTEM_SETTINGS_PATH', ...agentCfg }, settingsPath: path.join(os.tmpdir(), 'runs', 's_x', 'settings.json') });
  const plain = launchers.gigacode.env(ctx({}));
  assert.equal(plain.QWEN_HOME, undefined, 'no folder per run: every run would start signed out and open a browser login');
  assert.ok(plain.GIGACODE_SYSTEM_SETTINGS_PATH.endsWith('settings.json'));
  assert.deepEqual(launchers.gigacode.envKeys(ctx({})), ['GIGACODE_SYSTEM_SETTINGS_PATH']);
  const isolated = launchers.gigacode.env(ctx({ isolatedHome: true }));
  assert.equal(isolated.QWEN_HOME, path.join(os.tmpdir(), 'runs', 's_x', 'home'));
  assert.ok(launchers.gigacode.envKeys(ctx({ isolatedHome: true })).includes('QWEN_HOME'));
});

test('the MCP servers of a run: the person, the workspace and the run file merged, mcp.excluded left out (harness never)', () => {
  const dir = tmpDir();
  const w = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
  w(path.join(dir, 'user.json'), { mcpServers: { onework: {}, 'java-lsp': {} }, mcp: { excluded: ['onework'] } });
  w(path.join(dir, 'ws', '.gigacode', 'settings.json'), { mcpServers: { sourcecontrol: {} } });
  w(path.join(dir, 'run.json'), { mcpServers: { harness: {} }, mcp: { excluded: ['java-lsp', 'harness'] } });
  const names = runMcpNames({ settingsPath: path.join(dir, 'run.json'), cwd: path.join(dir, 'ws'), userSettingsPath: path.join(dir, 'user.json') });
  assert.deepEqual(names.sort(), ['harness', 'onework', 'sourcecontrol'], 'the run file excludes java-lsp; its list replaces the person one');
  rmrf(dir);
});

test('the user servers keep their native GigaCode definitions; backend args do not shadow them', () => {
  const dir = tmpDir();
  const from = path.join(dir, 'settings.json');
  fs.writeFileSync(from, JSON.stringify({ mcpServers: { onework: { httpUrl: 'http://o' }, sberci: { command: 'sberci' } } }));
  const config = { root: dir, mcpServersFrom: from, mcpServers: { sberci: { args: ['--fast'] } } };
  assert.deepEqual(Object.keys(agentMcpServersFor(config)), [], 'an imported backend file is not sent to another provider');
  assert.deepEqual(Object.keys(agentMcpServersFor(config, { cliReadsFile: true })), [], 'the CLI keeps its own names and arguments');
  assert.equal(cliReadsMcpFile(config, { launcher: 'gigacode', userSettingsPath: from }), true);
  assert.equal(cliReadsMcpFile(config, { launcher: 'qwen', userSettingsPath: from }), false);
  assert.equal(cliReadsMcpFile(config, { launcher: 'claude', userSettingsPath: from }), false);
  assert.equal(cliReadsMcpFile(config, { launcher: 'gigacode', userSettingsPath: path.join(dir, 'other.json') }), false);
  rmrf(dir);
});

test('managed MCP hard deny wins over legacy agent definitions', () => {
  const config = { root: process.cwd(), mcpDisabled: ['block'], agentMcpServers: { block: { command: 'mock' }, keep: { command: 'mock' } } };
  assert.deepEqual(Object.keys(agentMcpServersFor(config)), ['keep']);
});

test('MCP exclusions follow responsibility while read-only mode prevents a direct connection', () => {
  const config = {
    root: CODE_ROOT, agents: { mock: {} }, agentMcpServers: { heavy: { command: 'mock' } },
    orchestration: { mcpRoleExclude: { reviewer: ['heavy', 'harness'], researcher: ['research-only'], analyst: ['analyst-only'] } },
  };
  const worker = { agent: 'mock', role: 'worker', mcpInclude: ['heavy'] };
  const reviewer = { ...worker, role: 'reviewer' };
  assert.deepEqual(roleMcpExclusions(config, reviewer), ['heavy']);
  assert.deepEqual(roleMcpExclusions(config, { ...worker, readOnly: true }), []);
  assert.deepEqual(roleMcpExclusions(config, { ...reviewer, sddParticipant: { stage: 'research' } }), ['research-only']);
  assert.deepEqual(roleMcpExclusions(config, { ...worker, workflow: { intent: 'draft-sdd' } }), ['analyst-only']);
  assert.equal(canRequestMcp(config, reviewer, 'heavy'), false);
  assert.equal(canRequestMcp(config, { ...worker, readOnly: true }, 'heavy'), false);
  assert.equal(canRequestMcp(config, { ...worker, approvalMode: 'plan' }, 'heavy'), false);
  assert.equal(canRequestMcp(config, worker, 'heavy'), true);
});

test('direct MCP requests and run settings keep exclusions from all settings layers', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const userSettingsPath = path.join(dir, 'user.json');
  fs.writeFileSync(userSettingsPath, JSON.stringify({
    mcpServers: { disabled: { enabled: false }, userDenied: {} },
    excludeMCPServers: ['userDenied'],
  }));
  fs.mkdirSync(path.join(dir, '.gigacode'));
  fs.writeFileSync(path.join(dir, '.gigacode/settings.json'), JSON.stringify({
    mcpServers: { projectDenied: {} }, mcp: { excluded: ['projectDenied'] },
  }));
  const agentCfg = { userSettingsPath, settings: { mcp: { excluded: ['profileDenied'] } } };
  const config = { root: dir, agents: { fixture: agentCfg }, agentMcpServers: { profileDenied: { command: 'mock' }, keep: { command: 'mock' } } };
  const session = { agent: 'fixture', role: 'worker', cwd: dir };
  for (const name of ['disabled', 'userDenied', 'profileDenied', 'projectDenied']) assert.equal(canRequestMcp(config, session, name), false);
  assert.equal(canRequestMcp(config, session, 'keep'), true);
  const projected = agentMcpServersFor(config, { agentCfg, session, cwd: dir });
  const settings = sessionSettings({ agentCfg, session, agentMcpServers: projected, harnessMcp: { command: 'node' } });
  assert.deepEqual(settings.mcp.excluded.sort(), ['profileDenied', 'projectDenied', 'userDenied']);
  assert.deepEqual(Object.keys(settings.mcpServers).sort(), ['harness', 'keep']);
});
