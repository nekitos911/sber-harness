import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { discoverSddWorkflows, discoverTaskSkills, readSddWorkflow } from '../server/sdd-workflows.js';

function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-workflows-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(cwd);
  const write = (location, relative, text = 'Instruction') => {
    const file = path.join(location, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return file;
  };
  return { homeDir, cwd, root, write, discover: (overrides) =>
    discoverSddWorkflows({ cwd, homeDir, agentCfg: { launcher: 'gigacode' }, ...overrides }).resources };
}

const empty = { explore: null, propose: null, update: null, continue: null, apply: null, validate: null, verify: null };

test('stage advice reads only a requested skill from this project or the configured profile', (t) => {
  const { cwd, homeDir, write } = setup(t);
  const name = 'task-requirements-audit';
  write(homeDir, `.agents/skills/${name}/SKILL.md`, 'User guidance');
  const file = write(cwd, `.gigacode/skills/${name}/SKILL.md`, 'Project guidance');
  write(cwd, '.gigacode/skills/not-requested/SKILL.md');
  const selected = discoverTaskSkills([name, name, 'missing-reviewer'], { cwd, homeDir });
  assert.deepEqual(selected, [{ name, kind: 'skill', file }]);
  assert.deepEqual(readSddWorkflow(selected[0]).invocation, { tool: 'skill', args: { skill: name } });
  assert.equal(readSddWorkflow(selected[0]).text, 'Project guidance');
  fs.writeFileSync(file, 'Revised project guidance');
  assert.equal(readSddWorkflow(selected[0]), null);
});

test('empty setup and full-task/archive/sync alone leave all SDD workflows to native fallback', (t) => {
  const { cwd, homeDir, write, discover } = setup(t);
  assert.deepEqual(discover(), empty);
  write(cwd, '.gigacode/commands/full-task.md');
  write(cwd, 'full-task.md');
  write(homeDir, '.gigacode/commands/opsx-archive.md');
  write(homeDir, '.agents/skills/openspec-sync-specs/SKILL.md');
  write(homeDir, '.gigacode/commands/opsx-status.md');
  assert.deepEqual(discover(), empty);
  assert.equal(readSddWorkflow(null), null);
});

test('each stage resolves its own resource, with a namespace only for a matching file', (t) => {
  const { cwd, homeDir, write, discover } = setup(t);
  const explore = write(cwd, '.gigacode/skills/openspec-explore/SKILL.md', 'Explore');
  const propose = write(homeDir, '.gigacode/commands/opsx/propose.md', 'Propose');
  const update = write(homeDir, '.agents/skills/openspec-update-change/SKILL.md', 'Update');
  const apply = write(homeDir, '.gigacode/commands/opsx-apply.toml', 'Apply');
  const validate = write(cwd, '.gigacode/commands/opsx-validate.md', 'Validate');
  const nested = write(homeDir, '.gigacode/commands/opsx/validate.md', 'Named');
  assert.equal(discover({ validateName: 'opsx:validate' }).validate.file, nested);
  const verify = write(homeDir, '.gigacode/skills/openspec-verify-change/SKILL.md', 'Verify');
  write(homeDir, '.gigacode/commands/unrelated/explore.md');
  const result = discover();
  assert.deepEqual(result, {
    explore: { kind: 'skill', name: 'openspec-explore', file: explore },
    propose: { kind: 'command', name: 'opsx:propose', file: propose },
    update: { kind: 'skill', name: 'openspec-update-change', file: update },
    continue: null,
    apply: { kind: 'command', name: 'opsx-apply', file: apply },
    validate: { kind: 'command', name: 'opsx-validate', file: validate },
    verify: { kind: 'skill', name: 'openspec-verify-change', file: verify },
  });
  assert.deepEqual(readSddWorkflow(result.explore), {
    ...result.explore, text: 'Explore', invocation: { tool: 'skill', args: { skill: 'openspec-explore' } },
  });
  assert.equal(readSddWorkflow(result.propose).invocation.command, '/opsx:propose');
  assert.equal(readSddWorkflow(result.apply).invocation.command, '/opsx-apply');
  assert.equal(readSddWorkflow(result.apply, { documentationOnly: true }), null);
  assert.equal(readSddWorkflow(result.update, { documentationOnly: true }).text, 'Update');
});

test('nearest project source wins, then configured directories, then canonical user directories', (t) => {
  const { cwd, homeDir, root, write, discover } = setup(t);
  fs.mkdirSync(path.join(cwd, '.git'));
  const child = path.dirname(write(cwd, 'sub/code.txt'));
  const repo = write(cwd, '.agents/skills/openspec-explore/SKILL.md');
  const local = write(child, '.gigacode/commands/opsx-explore.md');
  const customExplore = write(homeDir, 'custom-skills/openspec-explore/SKILL.md');
  const customUpdate = write(root, 'custom-commands/opsx-update.md');
  const userExplore = write(homeDir, '.gigacode/skills/openspec-explore/SKILL.md');
  const userUpdate = write(homeDir, '.gigacode/commands/opsx-update.md');
  const opts = { cwd: child, agentCfg: { skillsDir: '~/custom-skills', commandsDir: path.dirname(customUpdate) } };
  assert.equal(discover(opts).explore.file, local);
  assert.equal(discover(opts).update.file, customUpdate);
  fs.unlinkSync(local);
  assert.equal(discover(opts).explore.file, repo);
  fs.unlinkSync(repo);
  assert.equal(discover(opts).explore.file, customExplore);
  assert.equal(discover({ cwd: child }).explore.file, userExplore);
  assert.equal(discover({ cwd: child }).update.file, userUpdate);
});

test('a checkout, a linked checkout, and a shared project folder never borrow from sibling repos', (t) => {
  const { cwd, homeDir, root, write, discover } = setup(t);
  const other = path.join(root, 'other');
  const linked = path.join(root, 'linked');
  fs.mkdirSync(other);
  write(linked, '.git', 'gitdir: ../repo/.git/worktrees/linked');
  const projectDirs = [cwd, other];
  write(other, '.gigacode/commands/opsx-update.md');
  write(cwd, '.gigacode/commands/opsx-propose.md');
  assert.equal(discover({ cwd: root, projectDirs }).update, null);
  assert.equal(discover({ projectDirs }).update, null);
  assert.equal(discover({ cwd: linked, projectDirs }).propose, null);
  const escape = path.join(cwd, '.gigacode', 'skills');
  const foreign = path.dirname(path.dirname(write(other, '.agents/skills/openspec-propose/SKILL.md')));
  fs.symlinkSync(foreign, escape, process.platform === 'win32' ? 'junction' : 'dir');
  const fallback = write(homeDir, '.agents/skills/openspec-propose/SKILL.md');
  assert.equal(discover({ projectDirs }).propose.file, path.join(cwd, '.gigacode/commands/opsx-propose.md'));
  fs.unlinkSync(path.join(cwd, '.gigacode/commands/opsx-propose.md'));
  assert.equal(discover({ projectDirs }).propose.file, fallback);
});

test('discovery never reads instruction bodies, and bounded reads reject stale or unverified resources', (t) => {
  const { cwd, write, discover } = setup(t);
  write(cwd, '.gigacode/commands/opsx-verify.md', 'a'.repeat(64 * 1024 + 1));
  const file = write(cwd, '.gigacode/commands/opsx-explore.md', 'Read only');
  const before = fs.statSync(file, { bigint: true });
  const spy = t.mock.method(fs, 'readFileSync', () => assert.fail('resolver read a file before selection'));
  const dirSpy = t.mock.method(fs, 'readdirSync', () => assert.fail('resolver enumerated a directory'));
  const resources = discover();
  const resource = resources.explore;
  spy.mock.restore();
  dirSpy.mock.restore();
  assert.equal(readSddWorkflow(resources.verify, { maxBytes: 128 * 1024 }), null);
  assert.equal(readSddWorkflow(resource, { maxBytes: 8 }), null);
  assert.equal(readSddWorkflow(resource, { maxBytes: 9 }).text, 'Read only');
  assert.equal(readSddWorkflow({ ...resource }), null);
  const after = fs.statSync(file, { bigint: true });
  assert.deepEqual([after.size, after.mtimeNs, after.ctimeNs], [before.size, before.mtimeNs, before.ctimeNs]);
  fs.writeFileSync(file, 'Replaced instruction');
  assert.equal(readSddWorkflow(resource), null);
  const newer = discover().explore;
  assert.equal(readSddWorkflow(newer).text, 'Replaced instruction');
  fs.unlinkSync(file);
  assert.equal(readSddWorkflow(newer), null);
  assert.equal(discover().explore, null);
});


test('continue resolves installed skills or physically namespaced commands in documentation mode', (t) => {
  const { cwd, homeDir, write, discover } = setup(t);
  const local = write(cwd, '.gigacode/commands/opsx/continue.md', 'Next unfinished artifact');
  const global = write(homeDir, '.agents/skills/openspec-continue-change/SKILL.md', 'Continue selected change');
  write(cwd, '.gigacode/commands/another/continue.md');
  const first = discover().continue;
  assert.deepEqual(first, { kind: 'command', name: 'opsx:continue', file: local });
  assert.equal(readSddWorkflow(first, { documentationOnly: true }).invocation.command, '/opsx:continue');
  fs.unlinkSync(local);
  assert.equal(readSddWorkflow(first), null);
  const fallback = discover().continue;
  assert.deepEqual(fallback, { kind: 'skill', name: 'openspec-continue-change', file: global });
  assert.equal(readSddWorkflow(fallback, { documentationOnly: true }).text, 'Continue selected change');
  fs.unlinkSync(global);
  assert.equal(discover().continue, null);
});

test('general task-skill discovery cannot bypass the documentation boundary', (t) => {
  const { cwd, homeDir, write } = setup(t);
  const names = ['openspec-apply-change', 'openspec-archive-change', 'openspec-sync-specs', 'opsx-onboard', 'opsx:ff', 'openspec-continue-change'];
  for (const name of names) write(cwd, '.agents/skills/' + name.split(':').join('/') + '/SKILL.md');
  const resources = discoverTaskSkills(names, { cwd, homeDir });
  assert.equal(resources.length, names.length);
  for (const skill of resources.slice(0, -1)) {
    assert.ok(readSddWorkflow(skill));
    assert.equal(readSddWorkflow(skill, { documentationOnly: true }), null);
  }
  assert.ok(readSddWorkflow(resources.at(-1), { documentationOnly: true }));
});
