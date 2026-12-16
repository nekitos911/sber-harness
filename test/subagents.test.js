// Sub-agents as real chats (Level 2): worker_run / the built-in-compatible harness `agent` tool, profiles, waiting,
// timeout over MCP, the context block, and installing the shipped command/skill on explicit request.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { TEST_POLICY_HINT } from '../server/check-policy.js';
import { parseProfile, SUBAGENT_CONTEXT, DELEGATION, TEMP_FILES, WORKTREE_RULE } from '../server/orchestration.js';
import { startTestServer, tmpDir, rmrf, waitFor, makeRepo, gitIn } from './helpers.js';

const root = tmpDir();
const agentsDir = path.join(root, 'agents');
const commandsDir = path.join(root, 'commands');
const skillsDir = path.join(root, 'skills');
const argvFile = path.join(root, 'argv.jsonl');
const PROFILE = '---\nname: java-reviewer\ndescription: Java reviewer\nmodel: review\napprovalMode: plan\ntools:\n  - read_file\n  - grep_search\n---\nТы ревьюер Java-кода.\n';
let h;

before(async () => {
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, 'java-reviewer.md'), PROFILE);
  // the background fixture calls general-purpose: its agent file names the model the CLI runs it with
  fs.writeFileSync(path.join(agentsDir, 'general-purpose.md'), ['---', 'name: general-purpose', 'model: GLM-5.3-Flash', '---', 'Общий.', ''].join('\n'));
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  h = await startTestServer({
    agents: { mock: { agentsDir, commandsDir, skillsDir } },
    agentMcpServers: { confluence: { command: process.execPath, args: [path.join(CODE_ROOT, 'scripts', 'mock-mcp.js')] } },
  });
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await h.close();
  rmrf(root);
});

const state = async () => (await h.api('GET', '/api/state')).body;
const messages = async (id) => (await h.api('GET', `/api/sessions/${id}/messages`)).body;
const chat = async (prompt) => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt })).body;

test('independent chats in one tree reserve files atomically until the turn stops', async () => {
  const first = await chat('#silent');
  const second = await chat('hello');
  await waitFor(async () => {
    const s = (await state()).sessions.find(row => row.id === second.id);
    return s?.turnCount === 1 && s.status === 'idle' && !s.turnClosing && !s.executionQueued;
  }, { what: 'the second chat has actually completed its first turn' });
  await h.api('POST', '/api/sessions/' + second.id + '/messages', { text: '#silent' });
  const call = (sid, tool, args = {}) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': sid });
  const claim = (sid, paths) => call(sid, 'worktree_claim', { paths });
  try {
    const resumed = await waitFor(() => fs.readFileSync(argvFile, 'utf8').trim().split('\n').map(JSON.parse)
      .find((run) => run.env.HARNESS_SESSION_ID === second.id && run.argv.includes('--resume')));
    assert.ok(!resumed.argv[resumed.argv.indexOf('-p') + 1].includes(first.id));
    const ids = [first.id, second.id];
    const results = await Promise.all(ids.map((id) => claim(id, ['shared.txt'])));
    assert.deepEqual(results.map((r) => r.body.ok).sort(), [false, true]);
    const owner = ids[results.findIndex((r) => r.body.ok)];
    const other = ids.find((id) => id !== owner);
    const lease = (await state()).sessions.find(s => s.id === owner).mcpLease.id;
    assert.equal((await claim(owner, ['./shared.txt'])).body.ok, true);
    assert.deepEqual((await claim(other, ['free.txt', './shared.txt'])).body, { ok: false, kind: 'physical_collision', file: 'shared.txt' });
    assert.equal((await claim(owner, ['free.txt'])).body.ok, true);
    const peers = (await call(other, 'worktree_peers')).body.peers;
    assert.ok(!peers.some((s) => s.id === owner));
    assert.equal((await claim(other, ['../outside'])).status, 400);
    await h.api('POST', '/api/sessions/' + owner + '/stop');
    await waitFor(async () => (await claim(other, ['shared.txt'])).body.ok);
    const stale = await h.api('POST', '/api/agent/worktree_claim', { paths: ['shared.txt'] }, {
      'x-harness-session': owner, 'x-harness-token': deriveMcpToken(h.srv.token, owner, lease),
    });
    assert.ok([401, 403, 409].includes(stale.status), JSON.stringify(stale.body));
    const renewed = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).writeClaims;
    assert.deepEqual(renewed[other].paths, ['shared.txt']);
    assert.equal(renewed[owner], undefined);
  } finally {
    for (const id of [first.id, second.id]) await h.api('POST', '/api/sessions/' + id + '/stop');
  }
});

test('claims use physical paths and repository identity across Windows aliases and linked Git checkouts', async () => {
  const first = makeRepo(path.join(root, 'first', 'same-name'));
  const unrelated = makeRepo(path.join(root, 'second', 'same-name'));
  const linked = path.join(root, 'linked');
  gitIn(first, 'worktree', 'add', '-qb', 'different-checkout-branch', linked);
  fs.mkdirSync(path.join(first, 'src'));
  fs.symlinkSync(path.join(first, 'src'), path.join(first, 'src-alias'), 'junction');
  fs.symlinkSync(unrelated, path.join(first, 'outside'), 'junction');
  const actors = [];
  const claim = (s, ...paths) => h.api('POST', '/api/agent/worktree_claim', { paths }, { 'x-harness-session': s.id });
  try {
    for (const cwd of [first, first, linked, unrelated]) {
      const { body } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: '#silent' });
      actors.push(body);
    }
    const [a, b, c, d] = actors;
    await waitFor(async () => actors.every(s => s.id) && (await state()).sessions.filter(s => actors.some(actor => actor.id === s.id) && s.status === 'running').length === 4);
    assert.equal((await claim(a, 'src-alias')).body.ok, true);
    assert.deepEqual((await claim(b, 'free', 'src\\child')).body, { ok: false, kind: 'physical_collision', file: 'src/child' });
    assert.equal((await claim(a, 'free')).body.ok, true);
    assert.equal((await claim(a, 'outside/new')).status, 400);
    const result = await claim(c, 'src/child');
    assert.deepEqual(result.body, { ok: true, warnings: [{ kind: 'path_overlap', relation: 'unknown', file: 'src/child' }] });
    assert.deepEqual((await claim(d, 'src/child')).body, { ok: true });
    const rows = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).writeClaims;
    assert.equal(rows[a.id].repo, rows[c.id].repo);
    assert.notEqual(rows[a.id].tree, rows[c.id].tree);
    assert.notEqual(rows[a.id].repo, rows[d.id].repo);
    assert.equal(rows[a.id].base, gitIn(first, 'rev-parse', 'HEAD'));
    assert.deepEqual(rows[a.id].paths, ['src', 'free']);
    assert.equal(rows[b.id], undefined);
  } finally {
    for (const s of actors) await h.api('POST', '/api/sessions/' + s.id + '/stop');
  }
});

test('profile frontmatter: scalars and a tools list, body = role prompt', () => {
  assert.deepEqual(parseProfile(PROFILE), {
    meta: { name: 'java-reviewer', description: 'Java reviewer', model: 'review', approvalMode: 'plan', tools: ['read_file', 'grep_search'] },
    body: 'Ты ревьюер Java-кода.',
  });
  assert.deepEqual(parseProfile('just a prompt'), { meta: {}, body: 'just a prompt' });
  assert.deepEqual(parseProfile('---\ntools: [a, "b"]\n---\nx').meta.tools, ['a', 'b']);
});

test('worker_run: a nested ephemeral chat with the profile, the caller gets the summary as the tool result', async () => {
  // a caller that asks (not «Полный доступ»): the plan profile keeps its read-only run
  const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, approvalMode: 'default', prompt: '#run java-reviewer Проверь diff #done всё чисто' })).body;
  const said = await waitFor(async () => (await messages(caller.id)).find((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000, what: 'tool result' });
  assert.match(said.text, /worker_run result: всё чисто/);
  const child = (await state()).sessions.find((s) => s.parentId === caller.id && s.ephemeral);
  // a «plan» profile runs as default + read-only allow-list: GigaCode's plan mode refuses worker_done itself
  assert.deepEqual([child.role, child.model, child.approvalMode, child.readOnly, child.title, child.taskId], ['worker', 'GLM-5.3-Flash-262k', 'default', true, 'java-reviewer · Проверь diff #done всё чисто', null]);
  assert.deepEqual([child.report.status, child.report.summary, child.waiter], ['done', 'всё чисто', true]);
  const first = (await messages(child.id)).find((m) => m.kind === 'user');
  // the profile's own words first, then what the run is restricted to, then the task
  assert.match(first.text, /^Ты ревьюер Java-кода\.\n\nРаботай только на чтение[^\n]*\n\n## Задание\nПроверь diff #done всё чисто$/);
  assert.ok(!(await state()).tasks.some((t) => /Проверь diff/.test(t.title)), 'no board task for a sub-agent');
  // its hooks (metrics) tell it is a sub-agent: GigaCode fires no SubagentStart/Stop for a harness one
  const runs = fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const env = runs.find((x) => x.env.HARNESS_SESSION_ID === child.id).env;
  assert.deepEqual([env.HARNESS_AGENT_TYPE, env.HARNESS_PARENT_SESSION_ID], ['java-reviewer', caller.id]);
  // the parent's CLI session id (known once its CLI said it: the mock calls before that on its first turn)
  await h.api('POST', `/api/sessions/${caller.id}/messages`, { text: '#run java-reviewer ещё раз #done ок' });
  const second = await waitFor(async () => (await state()).sessions.find((s) => s.parentId === caller.id && s.ephemeral && s.id !== child.id), { timeout: 20000, what: 'second sub-agent' });
  const parentCli = (await state()).sessions.find((s) => s.id === caller.id).externalSessionId;
  const env2 = await waitFor(() => fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.env.HARNESS_SESSION_ID === second.id)?.env, { what: 'its run' });
  assert.equal(env2.HARNESS_PARENT_CLI_SESSION_ID, parentCli);
  assert.equal(runs.find((x) => x.env.HARNESS_SESSION_ID === caller.id).env.HARNESS_AGENT_TYPE, undefined, 'the caller is no sub-agent');

  const quiet = await chat('#run java-reviewer просто посмотри');
  await waitFor(async () => (await messages(quiet.id)).some((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000 });
  const child2 = (await state()).sessions.find((s) => s.parentId === quiet.id && s.ephemeral);
  assert.equal(child2.report.status, 'no_report');
  assert.match(child2.report.summary, /Done\./, 'its last answer comes back');
});

test('harness `agent` alias: listed only in harness mode; builtin mode drops it and the context block', async () => {
  const caller = await chat('hi');
  await waitFor(async () => (await state()).sessions.find((s) => s.id === caller.id).status === 'idle');
  const names = async () => (await h.api('GET', '/api/agent/tools')).body.map((t) => t.name);
  assert.ok((await names()).includes('agent') && (await names()).includes('worker_run'));
  const r = await h.api('POST', '/api/agent/agent', { subagent_type: 'java-reviewer', prompt: 'проверь #done ок', description: 'ревью' }, { 'x-harness-session': caller.id });
  const child = (await state()).sessions.find((s) => s.id === r.body.sessionId);
  assert.deepEqual([child.parentId, child.ephemeral, child.model, child.title], [caller.id, true, 'GLM-5.3-Flash-262k', 'java-reviewer · ревью']);
  const done = await waitFor(async () => (await h.api('GET', `/api/agent/worker_wait?sessionId=${child.id}&timeoutMs=2000`)).body, { what: 'wait' });
  assert.ok(done.done === false || done.summary === 'ок');
  await waitFor(async () => (await h.api('GET', `/api/agent/worker_wait?sessionId=${child.id}&timeoutMs=2000`)).body.done, { what: 'settled' });

  await h.api('PUT', '/api/settings', { orchestration: { subagents: 'builtin' } });
  try {
    assert.ok(!(await names()).includes('agent') && (await names()).includes('worker_run'));
    const plain = await chat('без блока');
    const run = await waitFor(() => {
      try {
        return fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.env.HARNESS_SESSION_ID === plain.id);
      } catch {
        return null;
      }
    });
    assert.equal(run.argv[run.argv.indexOf('-p') + 1], [TEST_POLICY_HINT, TEMP_FILES, WORKTREE_RULE, 'без блока'].join('\n\n'),
      'the test policy and file rules stay without a sub-agent context block');
  } finally {
    await h.api('PUT', '/api/settings', { orchestration: { subagents: 'harness' } });
  }
  const withBlock = await chat('с блоком');
  const run2 = await waitFor(() => fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.env.HARNESS_SESSION_ID === withBlock.id));
  assert.equal(run2.argv[run2.argv.indexOf('-p') + 1],
    [TEST_POLICY_HINT, SUBAGENT_CONTEXT, DELEGATION, TEMP_FILES, WORKTREE_RULE, 'с блоком'].join('\n\n'));
});

test('worker_run over MCP: progress notifications while waiting; past its wait the sub-agent goes to the background, its result to come as a message', async () => {
  const caller = await chat('caller');
  await waitFor(async () => (await state()).sessions.find((s) => s.id === caller.id).status === 'idle');
  const mcp = spawn(process.execPath, [path.join(CODE_ROOT, 'mcp', 'harness-mcp.js')], {
    windowsHide: true,
    // the harness's own env would override URL and token: this child talks to the test server
    env: { HARNESS_URL: h.srv.url, HARNESS_TOKEN: h.srv.token, HARNESS_SESSION_ID: caller.id },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = [];
  let buf = '';
  mcp.stdout.setEncoding('utf8').on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  try {
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worker_run', arguments: { spec: '#silent', timeoutMin: 0.02 }, _meta: { progressToken: 'p1' } } })}\n`);
    const reply = await waitFor(() => lines.find((l) => l.id === 1), { timeout: 15000, what: 'tool reply' });
    const result = JSON.parse(reply.result.content[0].text);
    assert.equal(result.status, 'background', `not «timeout» and a result nobody receives: ${reply.result.content[0].text}`);
    assert.match(result.summary, /итог придёт тебе отдельным сообщением/);
    assert.ok(result.sessionId);
    assert.ok(lines.slice(0, lines.indexOf(reply)).some((l) => l.method === 'notifications/progress' && l.params.progressToken === 'p1'));
    const sub = (await state()).sessions.find((s) => s.id === result.sessionId);
    assert.equal(sub.status, 'running', 'the sub-agent keeps running');
    assert.deepEqual([sub.awaitedBy ?? null, sub.askedParent], [null, true], 'its result will reach the caller as a message');
    const report = { status: 'done', summary: 'background MCP fixture result' };
    const complete = () => h.api('POST', '/api/agent/worker_done', report, { 'x-harness-session': sub.id });
    assert.equal((await complete()).status, 200);
    const received = async () => (await messages(caller.id)).filter(m => m.from === sub.id && m.text.includes(report.summary));
    await waitFor(async () => (await received()).length, { what: 'background report in caller chat' });
    assert.equal((await complete()).body.duplicate, true);
    assert.equal((await received()).length, 1);
    assert.equal(lines.filter(l => l.id === 1).length, 1);
    await h.api('POST', `/api/sessions/${result.sessionId}/stop`);
  } finally {
    mcp.kill();
  }
});

test('shipped command and skill install only on request; a different file is not overwritten without force', async () => {
  let info = (await h.api('GET', '/api/agents/mock/info')).body;
  assert.deepEqual([info.commands['full-task-harness'], info.skills['harness-orchestration']], ['missing', 'missing']);
  assert.equal(info.orchestrationSkillPath, path.join(skillsDir, 'harness-orchestration', 'SKILL.md'));
  assert.equal((await h.api('POST', '/api/agents/mock/commands/install', { name: 'full-task-harness' })).body.status, 'installed');
  assert.equal((await h.api('POST', '/api/agents/mock/skills/install', {})).body.status, 'installed');
  const skill = info.orchestrationSkillPath;
  const shipped = fs.readFileSync(skill, 'utf8');
  fs.writeFileSync(skill, '\uFEFF' + shipped.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'));
  assert.equal((await h.api('GET', '/api/agents/mock/info')).body.skills['harness-orchestration'], 'installed');
  fs.writeFileSync(skill, 'custom skill');
  assert.equal((await h.api('POST', '/api/agents/mock/skills/install', {})).status, 409);
  assert.equal(fs.readFileSync(skill, 'utf8'), 'custom skill');
  const update = await h.api('POST', '/api/agents/mock/skills/install', { force: true });
  assert.equal(update.status, 200);
  assert.equal(fs.readFileSync(update.body.backupPath, 'utf8'), 'custom skill');
  assert.equal(fs.readFileSync(skill, 'utf8'), shipped);
  assert.equal((await h.api('POST', '/api/agents/mock/skills/install', { force: true })).body.backupPath, undefined);
  const target = path.join(commandsDir, 'full-task-harness.md');
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(CODE_ROOT, 'commands', 'full-task-harness.md'), 'utf8'));
  assert.ok(fs.existsSync(path.join(skillsDir, 'harness-orchestration', 'SKILL.md')));
  fs.writeFileSync(target, 'my own version');
  info = (await h.api('GET', '/api/agents/mock/info')).body;
  assert.deepEqual([info.commands['full-task-harness'], info.skills['harness-orchestration']], ['different', 'installed']);
  assert.equal((await h.api('POST', '/api/agents/mock/commands/install', { name: 'full-task-harness' })).status, 409);
  assert.equal(fs.readFileSync(target, 'utf8'), 'my own version');
  assert.equal((await h.api('POST', '/api/agents/mock/commands/install', { name: 'full-task-harness', force: true })).body.status, 'installed');
  assert.equal((await h.api('POST', '/api/agents/mock/commands/install', { name: 'nope' })).status, 404);
});

test('a same-worktree helper keeps its chat and provider context after settling; its depth limit still applies', async () => {
  const caller = await chat('#run java-reviewer #run java-reviewer #done внучка');
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000, what: 'result' });
  const child = (await state()).sessions.find((s) => s.parentId === caller.id && s.ephemeral);
  assert.ok(!child.persistent);
  const said = (await messages(child.id)).filter((m) => m.kind === 'assistant').map((m) => m.text).join(' ');
  assert.match(said, /worker_run failed: MCP tool is not allowed for this session/);
  assert.ok(!(await state()).sessions.some((s) => s.parentId === child.id && !s.virtual), 'no grandchild session');
  await waitFor(async () => (await state()).sessions.find((s) => s.id === child.id).report, { what: 'child reported' });
  const settledChild = (await state()).sessions.find((s) => s.id === child.id);
  assert.ok(!settledChild.archived && settledChild.externalSessionId);
  const previous = await messages(child.id);
  await waitFor(async () => !(await state()).sessions.find((s) => s.id === caller.id).pid, { what: 'caller settled' });
  const sent = (await h.api('POST', '/api/agent/send_message', { to: child.id, body: 'Допзадача по ПР #done второе готово' }, { 'x-harness-session': caller.id })).body;
  assert.equal(sent.accepted, true);
  assert.equal(sent.target, child.id);
  assert.ok(sent.receipt.id);
  assert.ok(!(await state()).sessions.find((s) => s.id === child.id).archived);
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'user' && m.from === child.id && /второе готово/.test(m.text)), { timeout: 20000, what: 'the second result' });
  const continued = (await state()).sessions.filter(s => s.id === child.id);
  assert.equal(continued.length, 1);
  assert.equal(continued[0].externalSessionId, settledChild.externalSessionId);
  const launches = fs.readFileSync(argvFile, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.env.HARNESS_SESSION_ID === child.id);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].argv[launches[1].argv.indexOf('--resume') + 1], settledChild.externalSessionId);
  const after = await messages(child.id);
  assert.ok(previous.every(message => after.some(item => item.id === message.id)));

  const toolsOf =async (sid) => (await h.api('GET', '/api/agent/tools', undefined, { 'x-harness-session': sid })).body.map((x) => x.name);
  assert.ok((await toolsOf(caller.id)).includes('agent'));
  assert.ok(!(await toolsOf(child.id)).includes('agent'), 'a helper at the depth limit has no agent tool');
});

test('a child in a new worktree is persistent and can keep its own settled helper', async () => {
  await h.api('PUT', '/api/settings', { orchestration: { maxSubagentDepth: 2 } });
  try {
  const repo = path.join(root, 'репо');
  makeRepo(repo);
  const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#runwt general-purpose #run java-reviewer #done помощник' })).body;
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 30000, what: 'result' });
  const child = (await state()).sessions.find((s) => s.parentId === caller.id && s.ephemeral);
  assert.equal(child.persistent, true);
  assert.notEqual(child.cwd, repo, 'its own worktree');
  const helper = (await state()).sessions.find((s) => s.parentId === child.id && s.ephemeral);
  assert.ok(helper, (await messages(child.id)).map(message => message.text).join('\n'));
  assert.ok(!helper.persistent);
  await waitFor(async () => (await state()).sessions.find((s) => s.id === helper.id).report, { what: 'helper reported' });
  assert.ok(!(await state()).sessions.find((s) => s.id === helper.id).archived);
  await waitFor(async () => (await state()).sessions.find((s) => s.id === child.id).report, { what: 'child settled' });
  assert.ok(!(await state()).sessions.find((s) => s.id === child.id).archived, 'the persistent child stays');
  for (const s of (await state()).sessions) if (s.pid) await h.api('POST', `/api/sessions/${s.id}/stop`);
  } finally {
    await h.api('PUT', '/api/settings', { orchestration: { maxSubagentDepth: 1 } });
  }
});

test('parent archive follows settled children only, and a late helper report leaves its parent archived', async t => {
  const dir = path.join(root, 'retention');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    defaultAgent: 'mock', history: { adopt: false }, agents: { mock: { launcher: 'mock', approvalMode: 'default' } },
    orchestration: { subagentRetention: 'keep' },
  }));
  const row = { kind: 'chat', agent: 'mock', launcherId: 'mock', cwd: dir, queue: [], lastActivityAt: Date.now(), createdAt: Date.now(),
    role: 'worker', status: 'done', report: { status: 'done', summary: 'готово' } };
  const sessions = [
    { ...row, id: 's_parent', role: 'coordinator' },
    { ...row, id: 's_other', role: 'coordinator' },
    { ...row, id: 's_settled', parentId: 's_parent' },
    { ...row, id: 's_live', parentId: 's_parent', status: 'idle', ephemeral: true, askedParent: true, report: null },
    { ...row, id: 's_double', parentId: 's_parent', sddImplementationOwner: 's_other' },
    { ...row, id: 's_pinned', parentId: 's_parent', pinnedAt: Date.now() },
    { ...row, id: 's_legacy', parentId: 's_parent', archived: true },
  ].map(s => ({ ...s, settingsPath: path.join(data, 'runs', s.id, 'settings.json') }));
  fs.writeFileSync(path.join(data, 'db.json'), JSON.stringify({ sessions }));
  let srv = await startServer({ port: 0, dataDir: data, configFile });
  t.after(() => srv.close());
  const api = async (method, endpoint, body, sid) => {
    const response = await fetch(srv.url + endpoint, { method, headers: { 'x-harness-token': srv.token,
      'content-type': 'application/json', ...(sid ? { 'x-harness-session': sid } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const all = async () => (await api('GET', '/api/state')).sessions;
  const by = async id => (await all()).find(s => s.id === id);
  assert.equal((await api('GET', '/api/settings')).orchestration.showFinishedSubagents, true, 'legacy keep means show');
  await api('PUT', '/api/settings', { orchestration: { showFinishedSubagents: false } });
  assert.equal((await api('GET', '/api/settings')).orchestration.showFinishedSubagents, false);
  assert.ok(!(await by('s_settled')).archived, 'display changes never archive');

  await api('POST', '/api/sessions/s_live/messages', { text: '#silent 30000' });
  await waitFor(async () => (await by('s_live')).pid, { what: 'live child' });
  await api('PATCH', '/api/sessions/s_parent', { archived: true });
  assert.equal((await by('s_settled')).archiveSource, 'parent');
  for (const id of ['s_live', 's_double', 's_pinned']) assert.ok(!(await by(id)).archived, id);
  assert.equal((await by('s_legacy')).archiveSource, undefined);
  await api('POST', '/api/agent/worker_done', { status: 'done', summary: 'late result' }, 's_live');
  assert.equal((await api('POST', '/api/agent/worker_done', { status: 'done', summary: 'late result' }, 's_live')).duplicate, true);
  assert.ok((await by('s_parent')).archived, 'the report does not reopen the parent');
  const entries = (await api('GET', '/api/sessions/s_parent/messages')).filter(message => message.text === 'late result');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].from, 's_live');
  assert.equal(entries[0].agentMessage.senderSessionId, 's_live');
  assert.equal(entries[0].agentMessage.status, 'done');
  assert.equal((await by('s_parent')).pid ?? null, null);
  await api('POST', '/api/sessions/s_live/stop', {});
  await srv.close();
  srv = await startServer({ port: 0, dataDir: data, configFile });
  assert.equal((await api('GET', '/api/settings')).orchestration.showFinishedSubagents, false);
  assert.equal((await by('s_settled')).archiveSource, 'parent');
  assert.equal((await by('s_legacy')).archived, true);
  assert.ok(!(await by('s_double')).archived);
  const saved = (await api('GET', '/api/sessions/s_parent/messages')).filter(message => message.text === 'late result');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].agentMessage.senderSessionId, 's_live');
});

test('a sub-agent asks its WAITING coordinator: the worker_run call returns the question; the answer goes on, the result comes as a message', async () => {
  const caller = await chat('#run helper Сначала уточни. #ask Какую ветку проверять? | develop | release');
  const said = await waitFor(async () => (await messages(caller.id)).find((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000, what: 'the call returns' });
  assert.match(said.text, /Субагент спрашивает: Какую ветку проверять\?/);
  assert.match(said.text, /answer_question/);
  const child = (await state()).sessions.find((s) => s.parentId === caller.id);
  assert.ok(!child.archived && !child.report, 'not settled while it waits for the answer');
  assert.equal(child.waitingFor, 'answer');
  await waitFor(async () => (await state()).sessions.find((s) => s.id === caller.id).status === 'idle', { what: 'caller idle' });

  const q = (await messages(child.id)).find((m) => m.kind === 'question');
  const args = { session_id: child.id, question_id: q.id, expected_turn: q.turn, answer: 'develop #done проверил develop' };
  assert.equal((await h.api('POST', '/api/agent/answer_question', args, { 'x-harness-session': caller.id })).status, 200);
  const result = await waitFor(async () => (await messages(caller.id)).find((m) => m.kind === 'user' && m.from === child.id &&
    m.agentMessage?.kind === 'report'), { timeout: 20000, what: 'the result as a message' });
  assert.equal(result.agentMessage.senderSessionId, child.id);
  assert.equal(result.agentMessage.status, 'done');
  assert.equal(result.text, 'проверил develop');
});

test('read-only sub-agents get a read-only allow-list; the harness marks its non-mutating tools readOnlyHint', async () => {
  const { launchers, READ_ONLY_ALLOWED_TOOLS } = await import('../server/launchers.js');
  const allowed = (session) => { const a = launchers.gigacode.buildArgs({ prompt: 'x', session: { approvalMode: 'default', ...session }, agentCfg: {} }); return a.flatMap((x, i) => (x === '--allowed-tools' ? [a[i + 1]] : [])); };
  assert.deepEqual(allowed({ readOnly: true }), READ_ONLY_ALLOWED_TOOLS);
  assert.ok(!allowed({ readOnly: true }).includes('run_shell_command(git)'), 'no git commit / push');
  assert.ok(allowed({}).includes('run_shell_command(git)'), 'an ordinary chat keeps the usual list');
  const tools = (await h.api('GET', '/api/agent/tools')).body;
  const hint = (n) => tools.find((t) => t.name === n)?.annotations?.readOnlyHint === true;
  assert.deepEqual(['worker_done', 'ask', 'send_message', 'worker_inspect', 'agent', 'worker_start'].map(hint), [true, true, true, true, false, false]);
});

test('an expanded slash command (/full-task) carries the harness rules: the «[harness]» block with the sub-agent rule', async () => {
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(path.join(commandsDir, 'probe-task.md'), ['---', 'description: probe', '---', 'Выполни задачу: {{args}}', ''].join('\n'));
  const before = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').length : 0;
  const c = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '/probe-task PROJ-1' })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === c.id)?.status !== 'running' && fs.existsSync(argvFile) && fs.readFileSync(argvFile, 'utf8').length > before, { what: 'the turn' });
  const sent = fs.readFileSync(argvFile, 'utf8').slice(before).trim().split('\n').map((l) => JSON.parse(l)).find((r) => (r.env?.HARNESS_SESSION_ID ?? r.sessionId) === c.id || r.argv?.some((a) => /PROJ-1/.test(a)));
  const prompt = sent.argv[sent.argv.indexOf('-p') + 1];
  assert.match(prompt, /^\[harness\] Ты работаешь внутри harness/, 'the harness block first, as before any first message');
  assert.ok(prompt.endsWith('Выполни задачу: PROJ-1'), 'then the command text');
  fs.rmSync(path.join(commandsDir, 'probe-task.md')); // the person's own commands are listed by another test
});

async function nativeChat(prompt) {
  await h.api('PUT', '/api/settings', { orchestration: { subagents: 'builtin' } });
  try {
    const caller = await chat(prompt);
    await waitFor(async () => (await state()).sessions.some((s) => s.virtual && s.parentId === caller.id));
    return caller;
  } finally { await h.api('PUT', '/api/settings', { orchestration: { subagents: 'harness' } }); }
}

test('a built-in sub-agent started with run_in_background: its chat stays past the turn and settles on the result in its output file', async () => {
  const caller = await nativeChat('#subagentbg');
  const kid = async () => (await state()).sessions.find((s) => s.parentId === caller.id);
  // the call answered «launched» at once: the chat is not archived with the turn and says it works in the background
  await waitFor(async () => (await kid())?.background, { what: 'the background chat' });
  assert.equal((await kid()).virtual, true);
  assert.equal((await kid()).model, 'GLM-5.3-Flash', 'the call named no model: the agent file own model is shown');
  // its result lands in the output file after the turn: the chat gets it as the answer, the parent's card shows it
  await waitFor(async () => (await messages((await kid()).id)).some((m) => m.kind === 'assistant' && m.text.includes('Контракт miszh сверён')), { timeout: 30000, what: 'the answer in the sub-agent chat' });
  const card = await waitFor(async () => (await messages(caller.id)).find((m) => m.kind === 'tool' && m.tool?.name === 'agent' && m.tool.output?.includes('Контракт miszh')), { timeout: 30000, what: 'the card' });
  assert.deepEqual([card.tool.status, card.tool.stillRunning], ['ok', false]);
  assert.equal((await kid()).status, 'done');
  // the parent's turn was over («жду вердикт»): it hears the answer as a message and goes on
  const woke = await waitFor(async () => (await messages(caller.id)).find((m) => m.kind === 'user' && /Фоновый субагент .* закончил.*Контракт miszh сверён/s.test(m.text)), { timeout: 30000, what: 'the parent woken with the answer' });
  assert.ok(woke);
  assert.equal((await messages(caller.id)).filter((m) => m.kind === 'user' && /Фоновый субагент/.test(m.text)).length, 1, 'told once');
});

test('a sub-agent of a «Полный доступ» caller never asks: its own mode gives way, a plan profile stays read-only', async () => {
  const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, approvalMode: 'auto', prompt: '#run helper посмотри #done ок' })).body;
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000, what: 'helper done' });
  const helper = (await state()).sessions.find((s) => s.parentId === caller.id);
  assert.deepEqual([helper.approvalMode, !!helper.readOnly], ['auto', false]);

  const strict = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, approvalMode: 'auto', prompt: '#run java-reviewer глянь #done ок' })).body;
  await waitFor(async () => (await messages(strict.id)).some((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000, what: 'reviewer done' });
  const reviewer = (await state()).sessions.find((s) => s.parentId === strict.id);
  // the caller's «Полный доступ» wins over a mode of the helper's own — but not over «только на чтение»: otherwise the
  // «plan» helper is let into everything the caller may do and every step of it asks the person
  assert.deepEqual([reviewer.approvalMode, !!reviewer.readOnly], ['default', true]);
  assert.match((await messages(reviewer.id)).find((m) => m.kind === 'user').text, /Работай только на чтение/);
});

test('first-run setup: the person\'s own commands and skills are found; setupDone and the free-text template are saved', async () => {
  fs.mkdirSync(path.join(skillsDir, 'full-task'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'full-task', 'SKILL.md'), '# mine');
  fs.writeFileSync(path.join(commandsDir, 'sdd.toml'), 'prompt = "x"');
  fs.mkdirSync(path.join(skillsDir, 'empty'), { recursive: true }); // no SKILL.md: not a skill
  const info = (await h.api('GET', '/api/agents/mock/info')).body;
  assert.deepEqual(info.userCommands, ['full-task', 'sdd'], 'harness\'s own command and skill are not listed');
  let s = (await h.api('PUT', '/api/settings', { user: { setupDone: true }, agents: { mock: { freePromptTemplate: '/sdd {text}{notes}' } } })).body;
  assert.deepEqual([s.user, s.agents.mock.freePromptTemplate], [{ setupDone: true }, '/sdd {text}{notes}']);
  assert.equal((await h.api('PUT', '/api/settings', { user: { roles: ['analyst'] } })).status, 400);
  assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { freePromptTemplate: '/sdd' } } })).status, 400, 'needs {text}');
  s = (await h.api('GET', '/api/settings')).body;
  assert.equal(s.user.setupDone, true);
});

test('the harness agent tool reaching the stream as «agent»: one chat per helper — the read-only copy goes, the tool line opens the real chat', async () => {
  const caller = await chat('#agentmcp general-purpose проверь возможности #done ок');
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'assistant' && m.text.includes('agent result:')), { timeout: 20000, what: 'result' });
  const kids = (await state()).sessions.filter((s) => s.parentId === caller.id);
  assert.deepEqual(kids.map((s) => !!s.virtual), [false], 'only the real helper chat, no virtual copy');
  const line = (await messages(caller.id)).find((m) => m.kind === 'tool' && m.tool?.name === 'agent');
  assert.equal(line.tool.subSessionId, kids[0].id, '«Открыть чат субагента» leads to the real chat');
  assert.match(kids[0].title, /general-purpose/);
});

test('ACP: the harness agent call comes first, its «agent» stream line later and without arguments — still no read-only copy', async () => {
  const caller = await chat('#agentlate general-purpose проверь поздно #done ок');
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'assistant' && m.text.includes('agent started late')), { timeout: 20000, what: 'the call' });
  const kids = (await state()).sessions.filter((s) => s.parentId === caller.id);
  assert.deepEqual(kids.map((s) => !!s.virtual), [false], 'only the real helper chat');
  const line = (await messages(caller.id)).find((m) => m.kind === 'tool' && m.tool?.name === 'agent');
  assert.equal(line.tool.subSessionId, kids[0].id);
});

test('«/name args» goes as the command file\'s own text, as the CLI sends it; the message keeps what was typed', async () => {
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(path.join(commandsDir, 'deep-check.md'), '---\ndescription: проверка\n---\nТы — оркестратор.\n\nЗадача:\n{{args}}\n');
  const argvOf = (sid) => waitFor(() => {
    try {
      return fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.env.HARNESS_SESSION_ID === sid);
    } catch {
      return null;
    }
  }, { what: 'argv' });
  const promptOf = (run) => run.argv[run.argv.indexOf('-p') + 1];
  const c = await chat('/deep-check PROJ-7 сверь со спекой');
  const prompt = promptOf(await argvOf(c.id));
  assert.ok(prompt.endsWith('Ты — оркестратор.\n\nЗадача:\nPROJ-7 сверь со спекой'), prompt.slice(-120));
  assert.ok(!prompt.includes('/deep-check') && !prompt.includes('description:'), 'no slash left for the CLI, no frontmatter');
  await waitFor(async () => (await messages(c.id)).find((m) => m.kind === 'user')?.command, { what: 'the command on the message' });
  const said = (await messages(c.id)).find((m) => m.kind === 'user');
  assert.equal(said.text, '/deep-check PROJ-7 сверь со спекой');
  assert.deepEqual([said.command.name, said.command.text], ['deep-check', 'Ты — оркестратор.\n\nЗадача:\nPROJ-7 сверь со спекой']);
  // no such command file: the CLI's own (a built-in, a skill), sent as typed
  const other = await chat('/nope-cmd x');
  assert.ok(promptOf(await argvOf(other.id)).startsWith('/nope-cmd x'));
});

test('orchestration.subagentMcpExclude: helpers start without those MCP servers, the chat that called them keeps them', async () => {
  const put = await h.api('PUT', '/api/settings', { orchestration: { subagentMcpExclude: ['confluence', 'harness'] } });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body.orchestration.subagentMcpExclude, ['confluence'], 'harness always comes: it is how helpers report');
  try {
    const caller = await chat('#run java-reviewer глянь #done ок');
    await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'assistant' && m.text.includes('worker_run result:')), { timeout: 20000 });
    const child = (await state()).sessions.find((s) => s.parentId === caller.id && s.ephemeral);
    const settingsOf = (id) => JSON.parse(fs.readFileSync(path.join(h.dataDir, 'runs', id, 'settings.json'), 'utf8'));
    assert.ok(settingsOf(child.id).mcp?.excluded.includes('confluence'));
    assert.ok(!settingsOf(caller.id).mcp?.excluded.includes('confluence'));
  } finally {
    await h.api('PUT', '/api/settings', { orchestration: { subagentMcpExclude: [] } });
  }
});

test('a sub-agent asks for an MCP server off for sub-agents: mcp_enable, then a restart on the same session with it; `mcp` at start', async () => {
  await h.api('PUT', '/api/settings', { orchestration: { subagentMcpExclude: ['confluence'] } });
  try {
    const settingsOf = (id) => JSON.parse(fs.readFileSync(path.join(h.dataDir, 'runs', id, 'settings.json'), 'utf8'));
    const caller = await chat('привет');
    await waitFor(async () => (await state()).sessions.find((s) => s.id === caller.id).status === 'idle', { what: 'caller idle' });
    const call = (sid, tool, args) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': sid });
    // the caller knows the task needs it: on from the start
    const wanted = (await call(caller.id, 'agent', { subagent_type: 'general-purpose', prompt: 'МСР нужен #done ок', mcp: ['confluence'], run_in_background: true })).body;
    await waitFor(async () => (await state()).sessions.find((s) => s.id === wanted.sessionId)?.report, { timeout: 20000, what: 'helper with mcp done' });
    assert.ok(!settingsOf(wanted.sessionId).mcp?.excluded.includes('confluence'));
    // found out on the way: asks, ends its turn, comes back with the server on the same CLI session
    const child = (await call(caller.id, 'agent', { subagent_type: 'general-purpose', prompt: 'Проверяю\n#hang 1500', run_in_background: true })).body;
    const active = await waitFor(async () => (await state()).sessions.find((s) => s.id === child.sessionId &&
      s.status === 'running' && s.pid && s.mcpLease), { what: 'helper running' });
    assert.ok(settingsOf(child.sessionId).mcp?.excluded.includes('confluence'));
    const enabled = await h.api('POST', '/api/agent/mcp_enable', { server: 'confluence' }, {
      'x-harness-session': child.sessionId, 'x-harness-token': deriveMcpToken(h.srv.token, active.id, active.mcpLease.id),
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    const r = enabled.body;
    assert.match(r.note, /Заверши ход сейчас/);
    const back = await waitFor(async () => (await messages(child.sessionId)).find((m) => m.kind === 'user' && /Запрошено переподключение MCP-сервера «confluence»/.test(m.text)), { timeout: 20000, what: 'continued' });
    assert.ok(back);
    await waitFor(async () => !settingsOf(child.sessionId).mcp?.excluded.includes('confluence'), { what: 'the new run has the server' });
    // a server that is not off: nothing to restart
    assert.match((await call(child.sessionId, 'mcp_enable', { server: 'onework' })).body.error, /disabled by policy/);
  } finally {
    await h.api('PUT', '/api/settings', { orchestration: { subagentMcpExclude: [] } });
  }
});

test('a background sub-agent of the CLI: its steps show as they are written; its process gone without a result — «оборвался», not «думает» forever', async () => {
  const caller = await nativeChat('#subagentbgsteps');
  const kid = async () => (await state()).sessions.find((s) => s.parentId === caller.id && s.background);
  await waitFor(async () => (await kid())?.background, { what: 'the background chat' });
  // the step from its file reaches its chat: the text and the tool call
  await waitFor(async () => { const ms = await messages((await kid()).id); return ms.some((m) => m.kind === 'assistant' && m.text === 'Читаю маршруты miszh') && ms.some((m) => m.kind === 'tool' && m.tool?.name === 'read_file'); }, { timeout: 20000, what: 'its steps' });
  // the process it lived in ended with the turn and no result came: settled as broken, the card says so
  const v = await waitFor(async () => { const x = await kid(); return x.status === 'failed' && x; }, { timeout: 30000, what: 'settled as broken' });
  assert.ok((await messages(v.id)).some((m) => /Оборвался: процесс CLI/.test(m.text)));
  const card = (await messages(caller.id)).find((m) => m.kind === 'tool' && m.tool?.subSessionId === v.id);
  assert.equal(card?.tool.stillRunning, false);
});

test('a new message to a chat whose background sub-agent works goes at once, and the sub-agent works on', async () => {
  const caller = await nativeChat('#subagentbgsteps #linger');
  const kid = async () => (await state()).sessions.find((s) => s.parentId === caller.id && s.background);
  await waitFor(async () => (await kid())?.status === 'running' && (await state()).sessions.find((s) => s.id === caller.id).status !== 'running', { timeout: 20000, what: 'turn over, sub-agent at work' });
  await h.api('POST', `/api/sessions/${caller.id}/messages`, { text: 'следующий шаг' });
  // not held: the message starts its turn now; the sub-agent is said to go on in the kept process
  await waitFor(async () => (await messages(caller.id)).some((m) => m.kind === 'system' && /продолжает работу в прежнем процессе агента/.test(m.text)), { what: 'the keep note' });
  await waitFor(async () => (await messages(caller.id)).filter((m) => m.kind === 'assistant').length >= 2, { timeout: 30000, what: 'the new turn answered' });
  assert.equal((await kid()).status, 'running', 'the sub-agent was not cut by the message');
  assert.ok(!(await messages((await kid()).id)).some((m) => /Прерван/.test(m.text)));
  assert.equal((await h.api('POST', `/api/sessions/${caller.id}/stop`)).status, 200); // «Остановить»: both go
  await waitFor(async () => (await kid()).status !== 'running', { what: 'the sub-agent stopped with the chat' });
});

test('«Остановить» on a chat whose background sub-agents still look busy: they leave «в работе»', async () => {
  const caller = await nativeChat('#subagentbgsteps #linger');
  const kid = async () => (await state()).sessions.find((s) => s.parentId === caller.id && s.background);
  // the process lingers after its result (the sub-agent lives inside it): the harness keeps it, the chat is «running»
  await waitFor(async () => (await kid())?.status === 'running', { what: 'background running' });
  await new Promise((r) => setTimeout(r, 9000)); // past exitGraceMs (8 s): still kept for its background sub-agent
  assert.equal((await kid()).status, 'running', 'the lingering process was not ended under its sub-agent');
  assert.equal((await h.api('POST', `/api/sessions/${caller.id}/stop`)).status, 200);
  const v = await waitFor(async () => { const x = await kid(); return x.status === 'stopped' && x; }, { what: 'stopped' });
  assert.ok((await messages(v.id)).some((m) => m.text === 'Остановлено пользователем'));
});
