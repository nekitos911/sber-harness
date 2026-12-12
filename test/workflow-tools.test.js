import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

test('workflow tools expose metadata in the chosen scope, with local worktree validation', async (t) => {
  const root = tmpDir('workflow tools ');
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  t.after(() => rmrf(root));
  for (const [key, value] of Object.entries({ HOME: home, USERPROFILE: home, MOCK_AGENT_ARGV_FILE: path.join(root, 'cli.jsonl') })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const projects = path.join(root, 'projects');
  const a = makeRepo(path.join(projects, 'alpha'));
  const b = makeRepo(path.join(projects, 'beta'));
  const linked = path.join(root, 'linked-alpha');
  gitIn(a, 'worktree', 'add', '-q', '-b', 'linked-alpha', linked);
  const aChild = path.join(a, 'child');
  fs.mkdirSync(aChild);
  const foreign = makeRepo(path.join(root, 'foreign'));
  const commands = path.join(root, 'agent-commands');
  const write = (dir, rel) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'Instruction body');
    return file;
  };
  const global = write(home, '.agents/skills/openspec-explore/SKILL.md');
  const configured = write(commands, 'opsx-propose.md');
  const alpha = write(a, '.gigacode/commands/opsx-explore.md');
  const manual = write(a, '.gigacode/commands/opsx-archive.md');
  const beta = write(b, '.gigacode/commands/opsx-update.md');
  const linkedVerify = write(linked, '.gigacode/commands/opsx/verify.md');
  write(foreign, '.gigacode/commands/opsx-apply.md');
  let mcpCalls = 0;
  const mcp = http.createServer((_req, res) => { mcpCalls++; res.writeHead(500).end(); });
  await new Promise((resolve) => mcp.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => mcp.close(resolve)));
  const h = await startTestServer({
    agents: { mock: { commandsDir: commands, modelsDiscovery: { prompt: '/models' } } },
    mcpServers: { probe: { url: 'http://127.0.0.1:' + mcp.address().port + '/mcp' } },
  });
  try {
    const { api } = h;
    const endpoint = '/api/agents/mock/workflow-tools';
    const get = (...entries) => api('GET', endpoint + '?' + new URLSearchParams(entries));
    const aWs = (await api('POST', '/api/workspaces', { path: a, name: 'Проект Alpha' })).body;
    const bWs = (await api('POST', '/api/workspaces', { path: b, name: 'Проект Beta' })).body;
    const chat = (await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: aChild })).body;
    assert.ok(aWs.id && bWs.id && chat.id);
    const st = await api('GET', '/api/state');
    assert.ok(st.body.features.includes('workflow-tools'));
    const legacy = await api('GET', '/api/agents/mock/info');
    assert.equal(legacy.status, 200);
    assert.ok(Object.hasOwn(legacy.body, 'models'));
    assert.equal(Object.hasOwn(legacy.body, 'resources'), false);

    const gitTrace = path.join(root, 'git.jsonl');
    const beforeTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = gitTrace;
    try {
      const unscoped = await api('GET', endpoint);
      assert.equal(unscoped.status, 200);
      assert.equal(unscoped.body.scopeLabel, 'Настройки агента и пользователя');
      assert.deepEqual(unscoped.body.resources, {
        explore: { kind: 'skill', name: 'openspec-explore', file: global },
        propose: { kind: 'command', name: 'opsx-propose', file: configured },
        update: null, continue: null, apply: null, validate: null, verify: null,
      });
      const ws = await get(['workspaceId', bWs.id]);
      assert.equal(ws.status, 200);
      assert.equal(ws.body.scopeLabel, 'Проект Beta');
      assert.deepEqual(ws.body.resources.update, { kind: 'command', name: 'opsx-update', file: beta });
      assert.equal(ws.body.resources.explore.file, global);

      const session = await get(['sessionId', chat.id], ['cwd', foreign], ['workspaceId', bWs.id]);
      assert.equal(session.status, 200);
      assert.equal(session.body.scopeLabel, 'child');
      assert.equal(session.body.resources.explore.file, alpha);
      assert.equal(session.body.catalog, undefined);
      const catalog = (await get(['sessionId', chat.id], ['catalog', '1'])).body;
      assert.equal(catalog.resources.explore.file, alpha);
      assert.equal(catalog.resources.archive, undefined);
      assert.ok(catalog.catalog.some((r) => r.kind === 'command' && r.file === alpha));
      assert.ok(catalog.catalog.some((r) => r.kind === 'skill' && r.file === global));
      assert.ok(catalog.catalog.some((r) => r.kind === 'command' && r.name === 'opsx-archive' && r.file === manual));
      assert.ok(!catalog.catalog.some((r) => r.file === beta || Object.hasOwn(r, 'text')));
      assert.equal(session.body.resources.update, null);
      const explicit = await get(['cwd', linked], ['workspaceId', bWs.id]);
      assert.equal(explicit.status, 200);
      assert.equal(explicit.body.scopeLabel, 'linked-alpha');
      assert.deepEqual(explicit.body.resources.verify, { kind: 'command', name: 'opsx:verify', file: linkedVerify });
      assert.equal(explicit.body.resources.update, null);
      assert.equal(explicit.body.resources.explore.file, global);
      assert.equal((await get(['cwd', a])).body.scopeLabel, 'Проект Alpha');

      assert.equal((await get(['cwd', foreign], ['workspaceId', aWs.id])).status, 400);
      assert.equal((await get(['cwd', aChild])).status, 400);
      assert.equal((await get(['cwd', 'alpha'])).status, 400);
      assert.equal((await get(['cwd', ''])).status, 400);
      assert.equal((await get(['sessionId', 'unknown'], ['cwd', a])).status, 404);
      assert.equal((await get(['workspaceId', 'unknown'])).status, 404);
      assert.equal((await api('GET', '/api/agents/unknown/workflow-tools')).status, 404);
      assert.equal((await api('GET', endpoint, undefined, { 'x-harness-token': 'invalid' })).status, 401);
      assert.equal(fs.existsSync(gitTrace), false, 'worktree validation uses local metadata');
      assert.equal(fs.existsSync(process.env.MOCK_AGENT_ARGV_FILE), false, 'GETs did not launch the CLI');
      assert.equal(mcpCalls, 0, 'GETs did not contact MCP');
      assert.equal(fs.readFileSync(alpha, 'utf8'), 'Instruction body');
    } finally {
      if (beforeTrace === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = beforeTrace;
    }
  } finally { await h.close(); }
});
