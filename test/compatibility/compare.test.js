import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const current = path.resolve(import.meta.dirname, '../..');
const baseline = process.env.HARNESS_COMPAT_BASE;

test('isolated user and project GigaCode compatibility', { timeout: 175000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-compat-'));
  const home = path.join(tmp, 'home');
  const project = path.join(tmp, 'projects', 'repo');
  const user = path.join(home, '.gigacode');
  const projectSettings = path.join(project, '.gigacode');
  const custom = path.join(tmp, 'custom');
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|windir|comspec|pathext|temp|tmp|lang|localappdata|appdata)$/i.test(name)));
  Object.assign(env, { HOME: home, USERPROFILE: home, HARNESS_USER_SETTINGS: path.join(user, 'settings.json'),
    HARNESS_TEST_NO_REAL_CLI: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig') });
  try {
    put(path.join(tmp, 'config.json'), { history: { adopt: false }, orchestration: { subagentRetention: 'keep' } });
    put(path.join(tmp, 'fixture.cmd'), '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
    put(path.join(project, 'GIGACODE.md'), 'Synthetic project context');
    put(path.join(tmp, 'included', 'GIGACODE.md'), 'Synthetic included context');
    put(path.join(project, 'nested', '.keep'), '');
    execFileSync('git', ['init', '-q', '--initial-branch=main'], { windowsHide: true, cwd: project, env, timeout: 10000 });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Fixture'],
      { windowsHide: true, cwd: project, env, timeout: 10000 });
    const mcp = { command: process.execPath, args: [path.join(current, 'scripts', 'mock-mcp.js')] };
    const hooks = names => ({ UserPromptSubmit: [{ hooks: names.map(name => ({ name, type: 'command', command: 'fixture-only', timeout: 5000 })) }] });
    put(path.join(user, 'settings.json'), { hooks: hooks(['user-security', 'native-hint']), mcpServers: { 'user-service': mcp, 'disabled-service': mcp } });
    put(path.join(projectSettings, 'settings.json'), { hooks: hooks(['project-security']), mcpServers: { 'project-service': mcp } });
    put(path.join(tmp, 'array-user-settings.json'), { mcpServers: ['user-array-service'] });
    for (const [layer, root] of [['user', user], ['custom', custom], ['project', projectSettings]]) {
      put(path.join(root, 'commands', layer + '-action.md'), layer + '-command {{args}}');
      put(path.join(root, 'agents', layer + '-reader.md'), '---\nmodel: ' +
        (layer === 'custom' ? 'review' : 'Fixture-' + layer + '-128k') + '\napprovalMode: plan\ntools: [read_file]\n---\n' + layer + '-profile');
      put(path.join(root, 'skills', layer === 'project' ? 'sample-shared' : 'sample-' + layer, 'SKILL.md'), layer + '-skill');
    }
    put(path.join(projectSettings, 'commands', 'custom-action.md'), 'project-command shadows custom');
    put(path.join(custom, 'commands', 'custom-only.md'), 'custom-command {{args}}');
    put(path.join(custom, 'agents', 'project-reader.md'), '---\napprovalMode: plan\n---\ncustom-profile');
    put(path.join(user, 'skills', 'sample-shared', 'SKILL.md'), 'user-shadowed-skill');
    const originalSettings = [path.join(user, 'settings.json'), path.join(projectSettings, 'settings.json')]
      .map(file => [file, fs.readFileSync(file)]);
    // Keep the baseline checkout untouched and reuse the candidate's installed packages.
    let before;
    if (baseline) {
      before = path.join(tmp, 'baseline-code');
      fs.mkdirSync(before);
      for (const name of ['server', 'scripts', 'mcp', 'skills', 'package.json']) fs.cpSync(path.join(baseline, name), path.join(before, name), { recursive: true });
      fs.symlinkSync(path.join(current, 'node_modules'), path.join(before, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const run = (label, root) => {
      const output = path.join(tmp, label);
      execFileSync(process.execPath, [path.join(import.meta.dirname, 'probe.mjs'), root, tmp, output, path.join(tmp, label + '-data')],
        { windowsHide: true, cwd: root, env, timeout: 85000, stdio: 'pipe' });
      return JSON.parse(fs.readFileSync(output + '.json', 'utf8'));
    };
    const results = { ...(before ? { baseline: run('baseline', before) } : {}), integration: run('integration', current) };
    for (const result of Object.values(results)) {
      assert.deepEqual(result.ordinary.hooks, ['user-security', 'native-hint', 'project-security']);
      assert.deepEqual(result.ordinary.mcpResponded, ['user-service', 'project-service']);
      assert.deepEqual(result.ordinary.contextFiles, ['Synthetic project context', 'Synthetic included context']);
      assert.deepEqual(result.projectCommand.promptHas, ['project-command']);
      assert.deepEqual(result.customCommand.promptHas, ['project-command']);
      assert.deepEqual(result.customOnlyCommand.promptHas, ['custom-command']);
      assert.deepEqual(result.userCommand.promptHas, ['user-command']);
      assert.deepEqual(result.skills, ['project-skill', 'custom-skill', 'user-skill']);
      assert.equal(result.customProfile.model, 'Fixture-Review');
      assert.equal(result.customProfile.mode, 'default');
      assert.equal(result.customProfile.permissionsWritten, false);
    }
    for (const [file, original] of originalSettings) assert.deepEqual(fs.readFileSync(file), original);
    const legacy = before && JSON.parse(fs.readFileSync(path.join(before, 'package.json'), 'utf8')).version === '0.1.4';
    const currentContracts = legacy ? [results.integration] : Object.values(results);
    // The current launcher leaves this user handler enabled. Older baselines
    // retain the behavior being compared, including their legacy suppression.
    assert.deepEqual(results.integration.native.hooks, ['user-security', 'native-hint', 'project-security']);
    if (results.baseline && !legacy) assert.deepEqual(results.baseline.native.hooks, ['user-security', 'project-security']);
    for (const result of currentContracts) {
      assert.deepEqual(result.native.mcpResponded, ['user-service', 'project-service']);
      assert.deepEqual(result.facilities.commands.names, ['fixture-action']);
      assert.deepEqual(result.facilities.hooks.map(hook => hook.source), ['user', 'project']);
      assert.ok(result.facilities.localCommands.some(entry => entry.name === 'custom-action' && entry.source === 'project'));
      for (const [name, source] of [['project-reader', 'project'], ['custom-reader', 'configured'], ['user-reader', 'user'], ['fixture-profile', 'provider']]) {
        assert.ok(result.facilities.profiles.some(entry => entry.name === name && entry.source === source));
      }
      assert.deepEqual(result.facilities.plugins, { identity: 'unknown' });
      assert.deepEqual(result.projectProfile.promptHas, ['project-profile']);
      assert.equal(result.projectProfile.model, 'Fixture-project');
      assert.deepEqual(result.userProfile.promptHas, ['user-profile']);
      assert.equal(result.customProfile.readOnly, true);
      assert.deepEqual(result.customProfile.catalogue, ['read_chat_history', 'whoami']);
      assert.deepEqual(result.customProfile.mcpResponded, []);
      assert.deepEqual(result.arrayCoordinatorMcp, ['harness']);
    }
    if (legacy) {
      assert.ok(results.baseline.native.hooks.includes('native-hint'));
      assert.deepEqual(results.baseline.projectProfile.promptHas, ['custom-profile']);
      assert.deepEqual(results.baseline.userProfile.promptHas, []);
      assert.equal(results.baseline.customProfile.readOnly, false);
      assert.deepEqual(results.baseline.customProfile.catalogue, ['read_chat_history', 'task_create', 'whoami']);
      assert.ok(results.baseline.arrayCoordinatorMcp.includes('user-array-service'));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
