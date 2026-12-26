import test from 'node:test';
import assert from 'node:assert/strict';
import { readPullRequest, mergePullRequest, declinePullRequest, prMutationState, prStatus, repoPulls, refreshTaskPr } from '../server/integrations/pr.js';
import { createTasks } from '../server/tasks.js';
import { gitIn, tmpDir, rmrf, startTestServer } from './helpers.js';
import { runMutation } from '../server/integrations/mutations.js';
import { CODE_ROOT } from '../server/config.js';
import fs from 'node:fs';
import path from 'node:path';

const pull = (state, repo = 'PROJ/service', index = 561) => ({
  index, state, html_url: 'https://code.example/sc/' + repo + '/pulls/' + index,
  head: { name: 'feature/example' }, base: { name: 'develop' },
  updated_at: '2026-12-10T09:00:00Z',
});
const configFor = (dataDir) => ({ dataDir, integrations: { pr: {
  enabled: true, server: 'fixture', listTool: 'git_list_pull_requests', urlPath: 'html_url',
} } });
const target = { project: 'PROJ', repository: 'service', repo: 'PROJ/service', index: 561 };

function initRepo(cwd, project = 'PROJ') {
  gitIn(cwd, 'init', '-q', '-b', 'feature/example');
  gitIn(cwd, 'remote', 'add', 'origin', 'https://code.example/' + project + '/service.git');
  return cwd;
}

test('task PR follows the primary base, even with another open PR on the same head', async t => {
  const cwd = initRepo(tmpDir());
  t.after(() => rmrf(cwd));
  const config = configFor(cwd);
  const tasks = createTasks({ store: { db: { tasks: [], seq: { task: 0 } }, save() {} }, bus: { send() {} } });
  const task = tasks.create({ title: 'Two targets', branch: 'feature/example', targets: ['develop', 'release'] });
  const other = { ...pull('open', target.repo, 562), base: { name: 'release' } };
  let rows = [other, pull('open')];
  const mcp = { callReadTool: async () => ({ structuredContent: { pulls: rows } }) };
  const refresh = () => refreshTaskPr({ config, mcp, tasks, task, cwd });
  await refresh();
  assert.equal(task.pr.index, 561);
  rows.reverse();
  assert.equal(await refresh(), false);
  rows = [other, pull('merged')];
  await refresh();
  assert.equal(task.pr.state, 'merged');
  rows = [other];
  await refresh();
  assert.equal(task.pr, null);
  tasks.update(task.id, { targets: ['release', 'develop'] });
  await refresh();
  assert.equal(task.pr.index, 562);
  tasks.update(task.id, { targets: ['develop', 'release'] });
  assert.equal(task.pr, null);
  rows = [pull('open')];
  mcp.callReadTool = async () => {
    tasks.update(task.id, { branch: 'feature/next' });
    return { structuredContent: { pulls: rows } };
  };
  assert.equal(await refresh(), false);
  assert.equal(task.pr, null);
});

test('a later reopening replaces a closed PR in both listings and branch status without reviving stale copies', async () => {
  const config = configFor(null);
  const closed = pull('declined');
  let row = closed;
  const mcp = { callReadTool: async (_, tool) => ({ structuredContent: tool === 'git_get_pull_request' ? row : { pulls: [row] } }) };
  const request = { config, mcp, ...target };
  await readPullRequest(request);
  row = pull('open');
  assert.deepEqual(await repoPulls(request), []);
  row = { ...row, updated_at: '2026-12-11T09:00:00Z' };
  assert.equal((await repoPulls(request))[0]?.state, 'open');
  assert.equal((await prStatus({ ...request, branch: row.head.name })).pr.state, 'open');
  row = closed;
  assert.deepEqual(await repoPulls({ ...request, state: 'declined' }), []);
});

test('PR routes bind each base independently and recover a rejected attempt locally without resubmitting', async t => {
  const cwd = initRepo(tmpDir());
  t.after(() => rmrf(cwd));
  const log = path.join(cwd, 'calls.jsonl');
  const pulls = [pull('open'), { ...pull('open', target.repo, 562), base: { name: 'release' } }];
  fs.writeFileSync(path.join(cwd, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls }));
  const h = await startTestServer({
    git: { autoFetch: false },
    integrations: { pr: { enabled: true, refreshSec: 0 } },
    mcpServers: { sourcecontrol: { transport: 'stdio', command: process.execPath,
      args: [path.join(CODE_ROOT, 'scripts/mock-mcp.js'), '--fixtures', cwd, '--server', 'sourcecontrol'], env: { MOCK_MCP_LOG: log } } },
  });
  t.after(() => h.close());
  const workspaceId = (await h.api('POST', '/api/workspaces', { path: cwd })).body.id;
  const ids = [];
  for (const base of ['develop', 'release']) {
    const task = (await h.api('POST', '/api/tasks', { title: base, workspaceId, targets: [base] })).body;
    await h.api('PATCH', '/api/tasks/' + task.id, { branch: 'feature/example' });
    ids.push(task.id);
  }
  const list = (await h.api('GET', '/api/prs?scope=tracked')).body;
  assert.deepEqual(list.items.map(p => [p.base, p.taskId]).sort(), [['develop', ids[0]], ['release', ids[1]]]);
  const request = { workspaceId, repo: target.repo, index: 561 };
  const status = async () => (await h.api('GET', '/api/prs/status?' + new URLSearchParams(request))).body;
  const key = ['update-pr', 'sourcecontrol', 'proj', 'service', 561];
  await assert.rejects(runMutation({ dataDir: h.dataDir }, key, async () => { throw new Error('lost reply'); }, { operation: 'merge-pr' }));
  const { mutation, receipt } = await status();
  assert.equal(mutation, 'unknown');
  assert.equal(receipt.operation, 'merge-pr');
  assert.equal((await h.api('POST', '/api/prs/decline', request)).status, 409);
  assert.deepEqual((await status()).receipt, receipt);
  const resolve = revision => h.api('POST', '/api/integrations/mutations/' + receipt.id + '/resolve',
    { revision, outcome: 'rejected', verified: true });
  assert.equal((await resolve('stale')).status, 409);
  assert.equal((await resolve(receipt.revision)).status, 200);
  assert.equal((await status()).mutation, null);
  assert.equal((await h.api('POST', '/api/prs/merge', { ...request, head: 'feature/example', base: 'release' })).status, 409);
  assert.equal((await status()).mutation, null);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).tool);
  assert.deepEqual(calls.filter(tool => /merge|decline/.test(tool)), []);
});

test('an exact read rejects a namesake from another project and never uses an absent list item', async () => {
  const config = configFor(null);
  const calls = [];
  const mcp = { callReadTool: async (_server, tool, args) => {
    calls.push([tool, args]);
    return { structuredContent: tool === 'git_get_pull_request' ? pull('merged', 'OTHER/service') : { pulls: [pull('declined', 'OTHER/service')] } };
  } };
  await assert.rejects(readPullRequest({ config, mcp, ...target }), /561/);
  assert.deepEqual(calls.map(([tool, args]) => [tool, args.project, args.repository]),
    [['git_get_pull_request', 'PROJ', 'service'], ['git_list_pull_requests', 'PROJ', 'service']]);
});

test('a provider acknowledgement without a confirmed state keeps the receipt until an exact terminal read', async () => {
  const dir = tmpDir('pr state ');
  try {
    const cwd = initRepo(dir);
    const config = configFor(dir);
    let status = 'open', mutations = 0;
    const mcp = {
      callReadTool: async () => ({ structuredContent: { pull: pull(status) } }),
      callTool: async () => { mutations++; return { content: [{ type: 'text', text: 'request accepted' }] }; },
    };
    await assert.rejects(mergePullRequest({ config, mcp, cwd, index: 561 }), (e) => !!e.details?.receipt);
    assert.equal(prMutationState(config, target), 'unknown');
    await assert.rejects(mergePullRequest({ config, mcp, cwd, index: 561 }), (e) => e.status === 409);
    assert.equal(mutations, 1);
    status = 'merged';
    assert.equal((await readPullRequest({ config, mcp, ...target })).state, 'merged');
    assert.equal(prMutationState(config, target), null);
  } finally { rmrf(dir); }
});

test('a concurrent opposite action and a replay after merge never reach the provider', async () => {
  const dir = tmpDir('pr gate ');
  try {
    const cwd = initRepo(dir, 'proj');
    const config = configFor(dir);
    let status = 'open', mutations = 0, release, started;
    const invoked = new Promise((resolve) => { started = resolve; });
    const pause = new Promise((resolve) => { release = resolve; });
    const mcp = {
      callReadTool: async () => ({ structuredContent: pull(status) }),
      callTool: async () => {
        mutations++;
        started();
        await pause;
        status = 'merged';
        return { structuredContent: { ok: true } };
      },
    };
    const pending = mergePullRequest({ config, mcp, cwd, index: 561 });
    await invoked;
    try {
      assert.equal(prMutationState(config, target), 'pending');
      await assert.rejects(declinePullRequest({ config, mcp, cwd, index: 561 }), { status: 409 });
    } finally { release(); }
    assert.equal((await pending).state, 'merged');
    await assert.rejects(mergePullRequest({ config, mcp, cwd, index: 561 }), { status: 409 });
    assert.equal(mutations, 1);
  } finally { rmrf(dir); }
});

test('a receipt from a differently cased clone blocks a repeat until positive reconciliation', async () => {
  const dir = tmpDir('pr legacy receipt ');
  try {
    const config = configFor(dir);
    await assert.rejects(runMutation(config, ['update-pr', 'fixture', 'PRoj', 'Service', 561],
      async () => { throw new Error('lost provider response'); }, { operation: 'merge-pr' }));
    assert.equal(prMutationState(config, target), 'unknown');
    const mcp = { callReadTool: async () => ({ structuredContent: pull('merged') }) };
    await readPullRequest({ config, mcp, ...target });
    assert.equal(prMutationState(config, target), null);
  } finally { rmrf(dir); }
});
