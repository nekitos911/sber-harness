import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { createWorkRouting } from '../server/work-routing.js';
import { tmpDir, rmrf } from './helpers.js';

const verify = { stage: 'verify', kind: 'command', name: 'opsx-verify', change: 'filter-list' };
const proposal = 'openspec/changes/filter-list/proposal.md';

function fixture(t) {
  const temp = tmpDir('verify-project-');
  t.after(() => rmrf(temp));
  const root = path.join(temp, 'projects');
  const put = (base, file, text = 'fixture') => {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    fs.writeFileSync(path.join(base, file), text);
  };
  const chat = { kind: 'chat', id: 'lead', atRoot: true, cwd: root, workspaceId: 'root', agent: 'mock',
    turnCount: 1, status: 'running', readOnly: true, providerCommands: { turn: 1, names: ['opsx-verify'] } };
  const db = { workspaces: [{ id: 'root', kind: 'root', path: root }], tasks: [], sessions: [chat],
    notifications: [], prefs: { agentAccessByWorkspace: {} } };
  const project = (id, dir = path.join(root, id)) => {
    fs.mkdirSync(dir, { recursive: true });
    db.workspaces.push({ id, name: id, path: dir, isGit: false });
    return dir;
  };
  const specs = project('specs');
  const code = project('code');
  put(specs, proposal);
  put(root, '.gigacode/commands/opsx-verify.md', 'CHECK {{args}}');
  put(specs, '.gigacode/commands/opsx-verify.md', 'UNRELATED METHOD');
  const config = { root, dataDir: path.join(temp, 'runtime'), orchestration: { smartFeatures: { skills: true } },
    agents: { mock: { launcher: 'mock', userHooks: false, userSettingsPath: path.join(temp, 'absent') } } };
  const sessions = { hooks: {}, find: id => id === chat.id ? chat : null, children: () => [], messages: () => [],
    isRunning: () => true, rootShellAllowed: s => s === chat && s.atRoot };
  const store = { db, save() {}, dataDir: config.dataDir };
  const routing = createWorkRouting({ store, sessions, config });
  const api = createOrchestration({ config, store, sessions, routing, tasks: { find: () => null }, bus: { send() {} } });
  t.after(() => api.closeWaits());
  const select = args => api.call('workflow_procedure', { ...verify, ...args }, chat.id, true);
  const inspect = async () => (await api.call('inspect_context', { include_procedures: true }, chat.id, true)).procedures;
  return { root, chat, db, specs, code, temp, project, sessions, put, select, inspect };
}

test('shared verify resolves the one exact change without invoking a command in the wrong cwd', async t => {
  const { root, chat, select, inspect, specs } = fixture(t);
  const result = await select();
  assert.equal(result.cwd, fs.realpathSync.native(specs));
  assert.equal(result.workspaceId, 'specs');
  assert.equal(result.changeDir, path.join(result.cwd, 'openspec/changes/filter-list'));
  assert.equal(result.access, 'read');
  assert.equal(result.state, 'inline');
  assert.equal(result.execution, 'unconfirmed');
  assert.equal(result.text, 'CHECK filter-list');
  assert.equal(result.invocation, undefined);
  assert.equal(chat.cwd, root);
  assert.equal(chat.workspaceId, 'root');
  assert.equal((await select()).state, 'already_delivered');
  assert.deepEqual((await inspect()).observations.map(r => [r.workspaceId, r.change, r.execution]),
    [['specs', verify.change, 'unconfirmed']]);
  chat.turnCount++;
  assert.deepEqual((await inspect()).observations, []);
});

test('same change in two projects requires an exact permitted project id', async t => {
  const { select, code, put, specs, inspect } = fixture(t);
  put(code, proposal);
  await assert.rejects(select(), { status: 409, message: /workspace_id/ });
  assert.equal((await select({ workspace_id: 'specs' })).cwd, fs.realpathSync.native(specs));
  assert.equal((await select({ workspace_id: 'code' })).cwd, fs.realpathSync.native(code));
  assert.deepEqual((await inspect()).observations.map(row => row.workspaceId), ['specs', 'code']);
  await assert.rejects(select({ workspace_id: 'outside' }), { status: 403 });
  await assert.rejects(select({ workspace_id: 'specs', change: '../outside' }), { status: 409 });
});

test('shared verify observes scope changes and never promotes outside, untrusted or sibling folders', async t => {
  const { chat, db, put, project, temp, root, sessions, select, inspect } = fixture(t);
  put(project('outside', path.join(temp, 'outside')), proposal);
  put(path.join(root, 'unregistered'), proposal);
  put(project('untrusted'), proposal);
  db.prefs.agentAccessByWorkspace.untrusted = { trusted: false };
  assert.equal((await select()).workspaceId, 'specs');
  for (const id of ['untrusted', 'outside', 'unregistered']) {
    await assert.rejects(select({ workspace_id: id }), { status: 403 });
  }
  chat.workRoute = { workspaceIds: ['code'] };
  assert.deepEqual((await inspect()).observations, []);
  await assert.rejects(select(), { status: 409 });
  await assert.rejects(select({ workspace_id: 'specs' }), { status: 403 });
  chat.workRoute = null;
  sessions.rootShellAllowed = () => false;
  await assert.rejects(select(), { status: 409 });
  await assert.rejects(select({ workspace_id: 'specs' }), { status: 403 });
});

test('workspace selection never spills over to other stages or a regular project chat', async t => {
  const { chat, select, code } = fixture(t);
  for (const stage of ['archive', 'sync', 'apply', 'ff', 'new', 'validate', 'explore']) {
    await assert.rejects(select({ stage, workspace_id: 'specs' }), { status: 403 });
  }
  Object.assign(chat, { atRoot: false, cwd: code, workspaceId: 'code' });
  await assert.rejects(select(), { status: 409 });
  await assert.rejects(select({ workspace_id: 'specs' }), { status: 403 });
});

test('shared verify rejects a change reached through a junction and invalidates prior observations', async t => {
  const { specs, select, inspect } = fixture(t);
  await select();
  const actual = path.join(specs, 'openspec/changes/filter-list');
  fs.renameSync(actual, actual + '-old');
  fs.symlinkSync(actual + '-old', actual, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await inspect()).observations, []);
  await assert.rejects(select({ workspace_id: 'specs' }), { status: 409 });
});
