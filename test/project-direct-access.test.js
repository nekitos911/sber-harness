import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function project(t, { plain = false, ...orchestration } = {}) {
  const root = tmpDir();
  const cwd = path.join(root, 'project');
  if (plain) fs.mkdirSync(cwd);
  else makeRepo(cwd);
  const h = await startTestServer({ worktreeRoot: path.join(root, 'trees'),
    agents: { mock: { approvalMode: 'auto', spawnGapMs: 0 } }, orchestration: { strategy: 'adaptive', ...orchestration } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: cwd });
  const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
  const active = id => waitFor(async () => (await sessions()).find(s => s.id === id && s.mcpLease && s.pid), { what: 'live mock turn' });
  const start = async (approvalMode) => {
    const { body: actor } = await h.api('POST', '/api/sessions', {
      kind: 'chat', agent: 'mock', cwd, approvalMode, prompt: 'Prepare release #hang 60000',
    });
    return active(actor.id);
  };
  const call = (actor, tool, args = {}) => h.api('POST', '/api/agent/' + tool, args, {
    'x-harness-token': deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id), 'x-harness-session': actor.id,
  });
  const op = (actor, action, args = {}) => call(actor, 'workspace_ops', { action, ...args });
  return { h, ws, cwd, active, start, call, op, sessions };
}

test('full project access follows a direct helper into a fresh worktree despite a reservation in the main checkout', async t => {
  const { start, active, call, op, cwd } = await project(t);
  const other = await start();
  const lead = await start('auto');
  assert.equal(lead.role, 'solo');
  const file = 'package.json';
  const write = { path: file, text: '{}' };
  assert.equal((await call(other, 'worktree_claim', { paths: [file] })).body.ok, true);
  assert.equal((await call(lead, 'worktree_claim', { paths: [file] })).body.kind, 'physical_collision');
  const peers = (await call(lead, 'worktree_peers')).body;
  assert.deepEqual(peers.peers, []);
  assert.ok(!JSON.stringify(peers).includes(other.id));
  const child = await call(lead, 'worker_run', { worktree: 'new', background: true, spec: 'Prepare isolated release #hang 60000' });
  assert.equal(child.status, 200, JSON.stringify(child.body));
  const helper = await active(child.body.sessionId);
  assert.notEqual(helper.cwd, cwd);
  assert.equal(helper.approvalMode, 'auto');
  const result = await call(helper, 'worktree_claim', { paths: [file] });
  assert.equal(result.body.ok, true);
  assert.equal(result.body.warnings[0].kind, 'path_overlap');
  assert.equal((await op(lead, 'areas')).body.access, 'writer');
  assert.equal((await op(helper, 'areas')).body.access, 'writer');
  assert.equal((await op(lead, 'write', write)).status, 409);
  assert.equal((await op(lead, 'write', { path: 'report.txt', text: 'ready' })).status, 200);
  assert.equal((await op(helper, 'write', write)).status, 200);
  assert.equal(fs.readFileSync(path.join(helper.cwd, file), 'utf8'), '{}');
  assert.equal(fs.existsSync(path.join(cwd, file)), false);
  assert.equal(fs.existsSync(path.join(helper.cwd, 'report.txt')), false);
  const depth = await call(helper, 'worker_start', { spec: 'nested' });
  assert.equal(depth.status, 403);
  assert.match(depth.body.hint, /глубин|ведущ/iu);
});

test('one project without Git supports the same full-access workspace operations without crossing its boundary', async t => {
  const { start, call, op, cwd } = await project(t, { plain: true });
  const lead = await start();
  assert.equal((await op(lead, 'areas')).body.access, 'writer');
  const claim = await call(lead, 'worktree_claim', { paths: ['notes.txt'] });
  assert.equal(claim.body.ok, true, JSON.stringify(claim.body));
  assert.equal((await op(lead, 'write', { path: 'notes.txt', text: 'notes' })).status, 200);
  assert.equal(fs.readFileSync(path.join(cwd, 'notes.txt'), 'utf8'), 'notes');
  assert.equal((await op(lead, 'write', { path: '../stray.txt', text: 'outside' })).status, 403);
  assert.equal(fs.existsSync(path.join(cwd, '../stray.txt')), false);
});

test('explicit analysis and interactive approvals cannot use workspace_ops as an unattended writer', async t => {
  const { start, op, cwd } = await project(t);
  for (const mode of ['plan', 'default']) {
    const reader = await start(mode);
    assert.equal((await op(reader, 'areas')).body.access, 'read-only');
    assert.equal((await op(reader, 'write', { path: 'forbidden.txt', text: mode })).status, 403);
  }
  assert.equal(fs.existsSync(path.join(cwd, 'forbidden.txt')), false);
});
