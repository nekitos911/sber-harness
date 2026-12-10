import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSddChange, inspectSddArtifacts, matchSddArtifact, refreshSddArtifacts, resolveSddArtifacts,
  SddCapabilityError } from '../server/sdd-artifacts.js';
import { discoverSddWorkflows, readSddWorkflow } from '../server/sdd-workflows.js';
import { initializeOpenSpecFixtureProject, installOpenSpecFixture } from './fixtures/synthetic-openspec.js';

function project(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-sdd-artifacts-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const cwd = path.join(temp, 'project');
  fs.mkdirSync(cwd);
  const put = (file, text) => {
    const absolute = path.join(cwd, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  const cli = () => installOpenSpecFixture(path.join(temp, 'fixture'));
  return { cwd, cli, put };
}

test('without OpenSpec CLI a local schema file cannot supply an imitation workflow', async (t) => {
  const { cwd, put } = project(t);
  put('openspec/schemas/spec-driven/schema.yaml', 'name: spec-driven');
  await assert.rejects(resolveSddArtifacts({ cwd, changeId: 'draft', env: { PATH: '' } }), (error) =>
    error instanceof SddCapabilityError && error.code === 'openspec-cli-missing' && error.alternative.kind === 'markdown');
  assert.equal(fs.existsSync(path.join(cwd, 'openspec', 'changes')), false);
});

test('CLI output supplies templates, status and wildcard scope, and stale digests revoke completeness', async (t) => {
  const { cwd, cli, put } = project(t);
  const { env, calls } = cli();
  const base = 'openspec/changes/add-export/';
  put(base + 'proposal.md', '# Proposal');
  put('openspec/changes/other/proposal.md', '# Other');
  await assert.rejects(resolveSddArtifacts({ cwd, env, candidateIds: ['add-export', 'other'] }), /Укажите/);
  const selected = await resolveSddArtifacts({ cwd, env, candidateIds: ['add-export'] });
  assert.equal(selected.source, 'openspec-cli');
  assert.equal(selected.artifacts[1].template, '# Fixture specs');
  assert.equal(inspectSddArtifacts(selected).nextArtifactId, 'specs');
  assert.equal(matchSddArtifact(selected, '../other/proposal.md'), null);
  assert.equal(matchSddArtifact(selected, 'specs/nested/export/spec.md').id, 'specs');
  put(base + 'specs/nested/export/spec.md', '# Export');
  put(base + 'design.md', '# Design');
  put(base + 'tasks.md', '# Tasks');
  assert.equal(inspectSddArtifacts(selected).nextArtifactId, null);
  const refreshed = await refreshSddArtifacts(selected, { env });
  const state = inspectSddArtifacts(refreshed);
  assert.equal(state.complete, true);
  assert.equal(state.files.length, 4);
  assert.match(state.files[0].digest, /^[0-9a-f]{64}$/);
  put(base + 'tasks.md', '# Tasks updated');
  assert.equal(inspectSddArtifacts(refreshed).complete, false);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line)[0]).sort(),
    ['instructions', 'instructions', 'instructions', 'instructions', 'status', 'status']);
});

test('native creation is explicit, scoped, and cancellable without initializing a project', async (t) => {
  const { cwd, cli } = project(t);
  const { env, calls } = cli();
  const changeId = 'new-change';
  await assert.rejects(createSddChange({ cwd, env, changeId }), { code: 'openspec-project-missing' });
  fs.mkdirSync(path.join(cwd, 'openspec', 'changes'), { recursive: true });
  await assert.rejects(createSddChange({ cwd, env, changeId }), { code: 'openspec-project-missing' });
  assert.equal(fs.existsSync(path.join(cwd, 'openspec', 'config.yaml')), false);
  initializeOpenSpecFixtureProject(cwd);
  await assert.rejects(resolveSddArtifacts({ cwd, env, changeId }), { code: 'openspec-change-missing' });
  await assert.rejects(createSddChange({ cwd, env, changeId, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(fs.existsSync(calls), false);
  const selected = await createSddChange({ cwd, env, changeId });
  assert.equal(selected.existing, true);
  assert.equal(inspectSddArtifacts(selected).nextArtifactId, 'proposal');
  assert.deepEqual(fs.readdirSync(selected.changeDir), ['.openspec.yaml']);
  assert.equal(fs.existsSync(path.join(cwd, '.git')), false);
  assert.equal(fs.readFileSync(path.join(cwd, 'openspec', 'config.yaml'), 'utf8'), 'schema: spec-driven\n');
  await assert.rejects(createSddChange({ cwd, env, changeId }), /уже существует/);
});

test('rejects symlinked changes and permits independently requested plain Markdown', async (t) => {
  const { cwd, put } = project(t);
  put('openspec/changes/other/proposal.md', '# Other');
  fs.symlinkSync(path.join(cwd, 'openspec', 'changes', 'other'), path.join(cwd, 'openspec', 'changes', 'redirect'), 'junction');
  await assert.rejects(resolveSddArtifacts({ cwd, changeId: 'redirect' }), /границ|ссылк/);
  const selected = await resolveSddArtifacts({ cwd, documentPath: 'docs/plan.md' });
  assert.equal(selected.source, 'markdown');
  assert.equal(matchSddArtifact(selected, 'docs/other.md'), null);
  assert.equal(matchSddArtifact(selected, 'docs/plan.md').id, 'document');
  assert.equal(inspectSddArtifacts(selected).complete, false);
  put('docs/plan.md', '# Plan');
  assert.equal(inspectSddArtifacts(selected).complete, true);
});

test('a real ff procedure is available for proposing when no propose procedure is installed', (t) => {
  const { cwd, put } = project(t);
  const read = () => readSddWorkflow(discoverSddWorkflows({ cwd, projectDirs: [cwd],
    homeDir: path.join(cwd, 'unconfigured-home') }).resources.propose, { documentationOnly: true });
  put('.agents/skills/openspec-ff-change/SKILL.md', 'Generate planning artifacts.');
  assert.equal(read()?.name, 'openspec-ff-change');
  put('.agents/skills/openspec-propose/SKILL.md', 'Use the proposal procedure.');
  assert.equal(read()?.name, 'openspec-propose');
});
