import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('optional MCP startup warning leaves the independent turn successful', async (t) => {
  const h = await startTestServer({ agents: { mock: { env: { MOCK_AGENT_MCP_WARNING: '1' } } } });
  t.after(() => h.close());
  const started = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt: 'Check the local fixture' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.id;
  const chat = await waitFor(async () => {
    const { body } = await h.api('GET', '/api/state');
    const row = body.sessions.find((session) => session.id === id);
    return row?.turnCount > 0 && !row.pid && ['idle', 'error'].includes(row.status) && row;
  });
  assert.equal(chat.status, 'idle');
  assert.ok(!chat.interrupted);
  const { body: messages } = await h.api('GET', '/api/sessions/' + id + '/messages');
  assert.ok(messages.some((message) => message.kind === 'assistant' && message.text.includes('Done.')));
  assert.ok(!messages.some((message) => message.kind === 'error'));
});

test('project discovery preserves other projects and catalog policy matches ordinary and worker launches', async (t) => {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  const a = makeRepo(path.join(projects, 'alpha'));
  const b = makeRepo(path.join(projects, 'beta'));
  fs.mkdirSync(path.join(a, '.gigacode'));
  fs.writeFileSync(path.join(a, '.gigacode', 'settings.json'), JSON.stringify({ mcp: { excluded: ['RepoIndex'] } }));
  const shim = path.join(temp, 'mcp-fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const connection = { command: process.execPath, args: [path.resolve('scripts/mock-mcp.js')] };
  const h = await startTestServer({
    defaultAgent: 'fixture',
    workspaces: { root: projects, repos: [a, b] },
    mcpServers: { RepoIndex: { command: process.execPath, agentEnabled: true, args: connection.args } },
    agentMcpServers: { BuildReports: connection },
    orchestration: { mcpRoleExclude: { worker: ['BuildReports'] } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve('scripts/mock-agent.js'), approvalModes: ['default'], approvalMode: 'default',
      modelsDiscovery: null, transport: 'headless',
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const api = async (method, endpoint, body, headers) => {
    const { status, body: result } = await h.api(method, endpoint, body, headers);
    assert.equal(status, 200, JSON.stringify(result));
    return result;
  };
  const { workspaces } = await api('GET', '/api/state');
  const alpha = workspaces.find(w => w.name === 'alpha');
  const beta = workspaces.find(w => w.name === 'beta');
  const catalog = async (workspace) => {
    const result = await api('GET', '/api/agents/fixture/workflow-tools?extensions=1&workspaceId=' + workspace.id);
    return result.extensions.mcp;
  };
  const settings = await api('GET', '/api/settings');
  const before = await catalog(beta);
  const fromA = await catalog(alpha);
  const fromB = await catalog(beta);
  assert.deepEqual(fromB, before);
  assert.deepEqual(await api('GET', '/api/settings'), settings);
  const entry = (rows, name) => rows.find(r => r.name === name && r.catalogScope === 'agent');
  assert.equal(entry(fromA, 'RepoIndex').available, false);
  assert.equal(entry(fromB, 'RepoIndex').available, true);
  assert.deepEqual([entry(fromB, 'BuildReports').available, entry(fromB, 'BuildReports').workerAvailable,
    entry(fromB, 'BuildReports').teamConfigurable], [true, false, false]);

  const open = workspace => api('POST', '/api/sessions', {
    agent: 'fixture', kind: 'chat', cwd: workspace.path, title: 'Проверка политики', prompt: 'Проверь тестовые инструменты.',
  });
  const chatA = await open(alpha);
  const chatB = await open(beta);
  const worker = await api('POST', '/api/agent/worker_start', { worktree: 'current', spec: '#done MCP checked' },
    { 'x-harness-session': chatB.id });
  const tools = async id => waitFor(() => {
    const file = path.join(h.dataDir, 'runs', id, 'settings.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
  }, { what: 'effective run settings' });
  assert.equal(Object.hasOwn(await tools(chatA.id), 'RepoIndex'), false);
  assert.equal(Object.hasOwn(await tools(chatB.id), 'RepoIndex'), true);
  assert.equal(Object.hasOwn(await tools(chatB.id), 'BuildReports'), true);
  assert.equal(Object.hasOwn(await tools(worker.id), 'BuildReports'), false);
});
