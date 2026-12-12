import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { agentProfileText, gigacodeFacilities, launchers, resolveMcpAccess, runMcpNames } from '../server/launchers.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

function write(root, relative, text) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

test('GigaCode: каталог и запуск в подпапке и связанном дереве изолированы от соседних проектов', async t => {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const home = path.join(temp, 'home');
  for (const key of ['USERPROFILE', 'HOME']) {
    const old = process.env[key];
    process.env[key] = home;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const repo = makeRepo(path.join(temp, 'project'));
  const other = makeRepo(path.join(temp, 'other'));
  const linked = path.join(temp, 'linked');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
  const child = path.join(repo, 'nested');
  const deep = path.join(linked, 'nested');
  fs.mkdirSync(deep);
  const secret = 'private-fixture-value';
  const setup = (root, name, extra = {}) => {
    write(root, '.gigacode/commands/git/check.md', name);
    write(root, '.gigacode/agents/check.md', '---\ndescription: ' + name + '\n---\n' + secret);
    write(root, '.gigacode/skills/check/SKILL.md', '---\ndescription: ' + name + '\n---\n' + secret);
    return write(root, '.gigacode/settings.json', JSON.stringify({
      mcpServers: { same: { command: secret, env: { KEY: secret } }, [name]: { command: secret } },
      hooks: { BeforeTool: [{ command: secret }] }, ...extra,
    }));
  };
  const userSettingsPath = setup(home, 'global');
  setup(repo, 'primary', { mcp: { excluded: ['global'] }, disableAllHooks: true });
  setup(child, 'nested');
  setup(other, 'foreign');
  setup(linked, 'feature');
  write(child, 'custom/check.md', secret);
  write(child, 'custom/extra.md', 'extra');
  write(child, 'custom/git/check.md', secret);
  write(child, '.gigacode/skills/off/SKILL.md', '---\nname: alias\n---\n' + secret);
  const agentCfg = { launcher: 'gigacode', userSettingsPath, agentsDir: 'custom', commandsDir: 'custom',
    disabledSkills: ['alias'], settings: { mcpServers: { same: { url: 'https://example.invalid/' + secret } } } };
  const h = await startTestServer({ agents: { fixture: agentCfg }, mcpServersFrom: userSettingsPath, workspaces: { repos: [repo, other] } });
  t.after(() => h.close());
  const workspaces = (await h.api('GET', '/api/state')).body.workspaces;
  const workspaceId = workspaces.find(w => w.path === repo).id;
  const get = scope => h.api('GET', '/api/agents/fixture/workflow-tools?' + new URLSearchParams({ extensions: '1', ...scope }));
  const read = async scope => {
    const response = await get(scope);
    assert.equal(response.status, 200);
    assert.doesNotMatch(JSON.stringify(response.body), /private-fixture-value|example\.invalid|foreign/);
    return response.body.extensions;
  };
  const global = await read({});
  assert.equal(global.profiles.find(p => p.name === 'check').description, 'global');
  assert.ok(!global.profiles.some(p => p.name === 'extra'));
  const inspect = async (scope, cwd, winner, root) => {
    const catalog = await read(scope);
    const command = catalog.commands.find(c => c.name === 'git:check');
    const expanded = launchers.gigacode.expandCommand('/git:check', { cwd, agentCfg });
    assert.equal(command.file, expanded.file);
    assert.equal(expanded.text, winner);
    assert.equal(catalog.profiles.find(p => p.name === 'check').description, winner);
    assert.match(agentProfileText(agentCfg, cwd, 'check'), new RegExp('description: ' + winner));
    assert.equal(catalog.skills.find(s => s.name === 'check').description, winner);
    const mcp = catalog.mcp.filter(row => row.catalogScope === 'agent');
    assert.equal(mcp.find(row => row.name === 'same').scope, root);
    const access = resolveMcpAccess(h.srv.config, { agentCfg, session: { cwd } });
    assert.equal(access.definitionOf('same').command, secret);
    assert.deepEqual(mcp.filter(row => row.available).map(row => row.name).sort(), runMcpNames({ cwd, userSettingsPath }).sort());
    return catalog;
  };
  const nested = await inspect({ cwd: child }, child, 'nested', child);
  assert.equal(nested.commands.find(c => c.name === 'git:check').shadowed.length, 3);
  assert.equal(nested.skills.find(s => s.name === 'check').shadowed.length, 2);
  assert.equal(nested.profiles.find(p => p.name === 'check').shadowed.length, 3);
  assert.equal(nested.profiles.find(p => p.name === 'extra').source, 'configured');
  assert.equal(nested.skills.find(s => s.name === 'off').enabled, false);
  assert.ok(nested.hooks.length === 3 && nested.hooks.every(h => h.disabledBy.scope === repo));
  assert.equal(nested.mcp.find(m => m.name === 'global').permissionReason, 'project_excluded');
  write(child, '.gigacode/skills/check/SKILL.md', '---\ndisabled: TRUE\n---\n' + secret);
  assert.equal((await read({ cwd: child })).skills.find(s => s.name === 'check').enabled, false);
  await inspect({ workspaceId }, repo, 'primary', repo);
  const tree = await inspect({ workspaceId, treePath: linked }, linked, 'feature', linked);
  assert.ok(tree.hooks.every(h => h.state === 'configured'));
  assert.doesNotMatch(JSON.stringify(tree), /primary|nested/);
  await inspect({ cwd: deep }, deep, 'feature', linked);
  assert.equal((await get({ workspaceId: workspaces.find(w => w.path === other).id, treePath: linked })).status, 400);
  assert.equal((await get({ workspaceId, treePath: deep })).status, 400);
  assert.equal((await get({ cwd: child, workspaceId })).status, 400);
});

test('GigaCode: папка без Git не наследует соседние настройки и команды через ссылки и ..', t => {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const cwd = path.join(temp, 'folder');
  fs.mkdirSync(cwd);
  const name = 'foreign-fixture-only';
  write(temp, '.gigacode/commands/' + name + '.md', 'private');
  write(temp, '.gigacode/agents/' + name + '.md', 'private');
  write(temp, '.gigacode/settings.json', JSON.stringify({ mcpServers: { [name]: { command: 'private' } } }));
  const agentCfg = { launcher: 'gigacode', userSettingsPath: write(temp, 'empty.json', '{}'),
    commandsDir: '../.gigacode/commands', agentsDir: '../.gigacode/agents' };
  const check = () => {
    const facilities = gigacodeFacilities({ agentCfg, cwd, projectDirs: [cwd], extensions: true });
    assert.ok(!facilities.localCommands.some(entry => entry.name === name));
    assert.ok(!facilities.profiles.some(entry => entry.name === name));
    assert.equal(agentProfileText(agentCfg, cwd, name), null);
    assert.equal(launchers.gigacode.expandCommand('/' + name, { cwd, agentCfg }), null);
    assert.equal(launchers.gigacode.expandCommand('/..:agents:' + name, { cwd, agentCfg }), null);
    assert.equal(resolveMcpAccess({}, { agentCfg, cwd, definitions: {} }).permission(name).available, false);
  };
  check();
  fs.symlinkSync(path.join(temp, '.gigacode'), path.join(cwd, '.gigacode'), 'junction');
  check();
});
