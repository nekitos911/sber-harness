import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { pendingWorktreeCreation } from '../server/worktree-creation.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('only a successful observed Git creation in the registered repository establishes its creator', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'svc'));
  const fixture = path.join(root, 'fixture.cjs');
  const dir = path.join(root, 'new checkout');
  const outside = path.join(root, 'external checkout');
  const gate = path.join(root, 'deliver-result');
  const command = `git -C "${repo}" worktree add -b checked "${dir}"`;
  fs.writeFileSync(fixture, `
    const fs = require('node:fs');
    const emit = event => console.log(JSON.stringify(event));
    const command = ${JSON.stringify(command)};
    const failed = ${JSON.stringify(`git -C "${repo}" worktree add -b external "${outside}"`)};
    emit({type:'tool_use', tool_name:'run_shell_command', tool_id:'failed', parameters:{command:failed}});
    emit({type:'tool_use', tool_name:'run_shell_command', tool_id:'create', parameters:{command}});
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      emit({type:'tool_result', tool_id:'failed', status:'error', output:'already exists'});
      require('node:child_process').execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'worktree', 'add', '-qb', 'checked', ${JSON.stringify(dir)}], { windowsHide: true });
      emit({type:'tool_result', tool_id:'create', status:'success', output:'Command: '+command+'\\nDirectory: (root)\\nOutput: OK\\nError: (none)\\nExit Code: 0\\nSignal: (none)\\nProcess Group PGID: 1'});
      emit({type:'result', status:'success'});
    }, 40);
    setTimeout(() => process.exit(0), 30000).unref();
  `);
  const h = await startTestServer({ workspaces: { root, repos: [repo] }, agents: { fixture: {
    launcher: 'mock', command: [process.execPath, fixture], modelsDiscovery: null,
  } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo, prompt: 'Create the checkout' })).body;
  await waitFor(async () => (await h.api('GET', '/api/sessions/' + s.id + '/messages')).body.some(m => m.tool?.id === 'create'));
  gitIn(repo, 'worktree', 'add', '-qb', 'external', outside);
  fs.writeFileSync(gate, '');
  const ws = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.isGit);
  const list = async () => (await h.api('GET', '/api/workspaces/' + ws.id + '/worktrees')).body;
  await waitFor(async () => (await list()).some(w => w.path === dir && w.meta.createdBySession === s.id));
  assert.equal((await list()).find(w => w.path === outside).createdBy, 'external');
  assert.equal(pendingWorktreeCreation(s, { name: 'run_shell_command', input: { command } }, [ws]), null);
  for (const suffix of [' && git status', '; echo success', ' | cat']) {
    assert.equal(pendingWorktreeCreation(s, { name: 'run_shell_command', input: { command: command + suffix } }, [ws]), null);
  }
  gitIn(repo, 'worktree', 'move', dir, path.join(root, 'original checkout'));
  gitIn(repo, 'worktree', 'add', '-qb', 'replacement', dir);
  assert.equal((await list()).find(w => w.path === dir).createdBy, 'external');
});

test('restart treats legacy inferred ownership as unknown and preserves explicit links and labels', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'svc'));
  const foreign = path.join(root, 'outside');
  gitIn(repo, 'worktree', 'add', '-qb', 'similar', foreign);
  const options = { workspaces: { root, repos: [repo] }, defaultAgent: 'mock', agents: { mock: { modelsDiscovery: null } } };
  const h = await startTestServer(options);
  let restarted;
  t.after(async () => { await restarted?.close(); await h.close(); rmrf(root); });
  const ws = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.isGit);
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root })).body;
  const task = (await h.api('POST', '/api/tasks', { title: 'Saved' })).body;
  const manual = (await h.api('POST', '/api/tasks', { title: 'Selected' })).body;
  const row = { path: foreign, workspaceId: ws.id, branch: 'similar' };
  await h.api('PATCH', '/api/tasks/' + manual.id, { worktrees: [row] });
  await h.srv.close();
  const file = path.join(h.dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const key = process.platform === 'win32' ? foreign.toLowerCase() : foreign;
  db.worktreeMeta = { [key]: { createdBy: 'agent', createdBySession: s.id, label: 'Manual label', note: 'Retain' } };
  const stored = db.tasks.find(item => item.id === task.id);
  Object.assign(stored, { location: 'root', assigneeSessionId: s.id, worktrees: [row] });
  stored.log.push({ by: 'harness', type: 'worktree', text: 'Агент создал рабочее дерево: svc · similar', data: row });
  fs.writeFileSync(file, JSON.stringify(db));
  restarted = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: options });
  const get = async url => (await fetch(restarted.url + url, { headers: { 'x-harness-token': restarted.token } })).json();
  const tree = (await get('/api/workspaces/' + ws.id + '/worktrees')).find(w => w.path === foreign);
  assert.equal(tree.createdBy, 'external');
  assert.equal(tree.meta.createdBySession, undefined);
  assert.equal(tree.meta.label, 'Manual label');
  assert.equal(tree.meta.note, 'Retain');
  const tasks = (await get('/api/state')).tasks;
  const restored = tasks.find(item => item.id === task.id);
  assert.deepEqual(restored.worktrees, []);
  assert.deepEqual(restored.unconfirmedWorktrees, [row]);
  assert.equal(restored.assigneeSessionId, s.id);
  assert.equal(tasks.find(item => item.id === manual.id).worktrees[0].path, foreign);
  assert.equal(gitIn(foreign, 'branch', '--show-current'), 'similar');
});
