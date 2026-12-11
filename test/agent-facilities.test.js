import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gigacodeFacilities } from '../server/launchers.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('discovery finds a CLI-advertised tool without a server status row or plan assignment', async t => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const init = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.stream-tool.ndjson', import.meta.url), 'utf8').split(/\r?\n/)[0]);
  delete init.mcp_servers;
  const entry = path.join(temp, 'init.cjs');
  fs.writeFileSync(entry, 'console.log(' + JSON.stringify(JSON.stringify(init)) + ');');
  const h = await startTestServer({ agents: { mock: { command: [process.execPath, entry] } },
    workspaces: { repos: [repo] }, agentMcpServers: { onework: { url: 'http://localhost:1/test' } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, role: 'solo', prompt: 'List tools' })).body;
  const inspect = async query => (await h.api('POST', '/api/agent/inspect_context', { mcp_query: query },
    { 'x-harness-session': chat.id })).body.facilities;
  const found = await waitFor(async () => {
    const result = await inspect('findIssues');
    return result?.mcp?.length && result;
  });
  assert.deepEqual(found.mcp[0].observedTools, ['mcp__onework__sbertrack_findIssues']);
  assert.equal(found.mcp[0].connectionState, 'unknown');
  assert.equal(found.blocked, false);
  const miss = await inspect('no_such_tool');
  assert.equal(miss.catalogMatch, false);
  assert.equal(miss.blocked, false);
  h.srv.config.mcpDisabled = ['onework'];
  assert.equal((await inspect('findIssues')).catalogMatch, false);
  assert.equal((await inspect('onework')).reason, 'globally_disabled');
});

test('optional hook declarations stay scoped, read-only and separate from session observations', t => {
  const cwd = tmpDir('facilities');
  t.after(() => rmrf(cwd));
  const userSettingsPath = path.join(cwd, 'user.json');
  const projectSettings = path.join(cwd, '.gigacode', 'settings.json');
  const settings = { hooks: { SessionStart: [{ command: 'private-test-command' }] } };
  fs.mkdirSync(path.dirname(projectSettings));
  fs.writeFileSync(userSettingsPath, JSON.stringify(settings));
  fs.writeFileSync(projectSettings, JSON.stringify({ hooks: { UserPromptSubmit: [{}] } }));
  const agentCfg = { userSettingsPath };
  const session = { cwd, mcpStatus: [{ name: 'optional-docs', status: 'configured' }], providerCommands: { turn: 1, names: ['describe'] } };
  const result = gigacodeFacilities({ agentCfg, session });
  assert.deepEqual(result.hooks, [
    { source: 'user', event: 'SessionStart', identity: 'unknown', state: 'configured' },
    { source: 'project', event: 'UserPromptSubmit', identity: 'unknown', state: 'configured' },
  ]);
  assert.deepEqual(result.commands, session.providerCommands);
  assert.equal(result.mcp[0].status, 'configured');
  assert.doesNotMatch(JSON.stringify(result), /private-test-command/);
  assert.ok(gigacodeFacilities({ agentCfg: { ...agentCfg, userHooks: false }, session }).hooks.every(h => h.state === 'disabled'));
  assert.deepEqual(JSON.parse(fs.readFileSync(userSettingsPath)), settings);
  fs.writeFileSync(userSettingsPath, 'null');
  fs.writeFileSync(projectSettings, 'unfinished');
  const unavailable = gigacodeFacilities({ agentCfg, cwd });
  assert.equal(unavailable.commands, null);
  assert.deepEqual(unavailable.hooks, []);
  assert.deepEqual(unavailable.mcp, []);
});

test('current chat and future role use separate scopes; blocked discovery is conditional on visible facts', async t => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'contracts'));
  const other = makeRepo(path.join(temp, 'other'));
  const profiles = path.join(repo, '.gigacode', 'agents');
  fs.mkdirSync(profiles, { recursive: true });
  fs.writeFileSync(path.join(profiles, 'review.md'), '---\napprovalMode: plan\ntools: [private_tool]\n---\nprivate profile body');
  const h = await startTestServer({ agents:{mock:{agentsDir:profiles}}, workspaces: { repos: [repo, other] }, mcpServers: {
    enterprise: { url: 'http://127.0.0.1:1/private', agentEnabled:true },
  } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = (await h.api('GET', '/api/state')).body;
  const own = state.workspaces.find(w => w.path === repo);
  const foreign = state.workspaces.find(w => w.path === other);
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', role: 'coordinator', cwd: repo, workspaceId: own.id })).body;
  const call = (args, id = owner.id) => h.api('POST', '/api/agent/inspect_context', args, { 'x-harness-session': id });
  const strangerTask = (await h.api('POST', '/api/tasks', {title:'private unrelated task',workspaceId:foreign.id})).body;
  assert.equal((await call({task_id:strangerTask.id})).status,403);
  const query = { workspace_id: own.id, role: 'worker', read_only: false, mcp_query: 'enterprise' };
  const initial = (await call(query)).body.facilities;
  assert.equal(initial.preview, true);
  assert.equal(initial.mcp.find(r => r.name === 'enterprise').direct, true, JSON.stringify(initial));
  assert.equal(initial.mcp[0].connectionState, 'unknown');
  assert.equal((await call({ ...query, known_fact: initial.factId })).body.facilities.unchanged, true);
  h.srv.config.orchestration.mcpRoleExclude = { worker: ['enterprise'] };
  const denied = (await call(query)).body.facilities;
  assert.equal(denied.blocked, true);
  assert.equal(denied.reason, 'role_excluded');
  assert.equal(denied.mcp[0].direct, false);
  assert.notEqual(denied.factId, initial.factId);
  assert.equal((await call(query)).body.facilities.unchanged, true);
  h.srv.config.orchestration.mcpRoleExclude = {};
  assert.equal((await call({ ...query, known_fact: denied.factId })).body.facilities.blocked, false);
  const reviewResponse = await call({ ...query, role: 'reviewer', profile: 'review', read_only: true });
  assert.equal(reviewResponse.status,200,JSON.stringify(reviewResponse.body));
  const reviewer = reviewResponse.body.facilities;
  assert.equal(reviewer.role, 'reviewer'); assert.equal(reviewer.readOnly, true);
  assert.equal(reviewer.mcp[0].direct, false);
  assert.doesNotMatch(JSON.stringify(reviewer), /private-test-secret|127\.0\.0\.1|private_tool|private profile body/);
  assert.equal((await call({ ...query, profile:'review' })).status,409);
  assert.equal((await call({ ...query, profile:'not-installed' })).status,409);
  assert.equal((await call({ ...query, workspace_id:foreign.id })).status,403);
  h.srv.config.orchestration.subagentMcpExclude = ['enterprise'];
  const deferred = (await call(query)).body.facilities;
  assert.equal(deferred.mcp[0].permissionReason, 'on_request');
  assert.equal(deferred.mcp[0].deferred, true);
  assert.equal(deferred.mcp[0].permitted, true);
  h.srv.config.orchestration.mcpRoleExclude = { team:['enterprise'] };
  const hardDeny = (await call(query)).body.facilities;
  assert.equal(hardDeny.mcp[0].permissionReason,'team_excluded');
  assert.equal(hardDeny.mcp[0].deferred,false);
  assert.notEqual(hardDeny.factId,deferred.factId);
  const current = (await h.api('GET', '/api/sessions/'+owner.id+'/mcp-discovery')).body;
  assert.equal(current.preview,false); assert.equal(current.role,'coordinator');
  assert.equal((await h.api('GET','/api/sessions/'+owner.id+'/mcp-discovery?nodeId=another-team')).status,403);
  assert.equal((await h.api('GET','/api/state')).body.sessions.length,state.sessions.length+1);
});
