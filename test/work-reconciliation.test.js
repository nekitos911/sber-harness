import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { collectIntegration, completedRepair, reconcileIntegration, recoverPreparedIntegration, sealIntegration, applyIntegration } from '../server/work-integration.js';
import { candidateEvidence, incompatibleIntegrationAssertions } from '../server/orchestration-evidence.js';
import { gitIdentity } from '../server/work-routing.js';
import { makeRepo, gitIn, tmpDir, rmrf } from './helpers.js';

const file = 'Module.ts';
const original = [
  'const prefix = "A";', '', 'function format(value: string) {', '  const a = value.trim();',
  '  const b = a.toString();', '  const c = b.slice();', '  return prefix + c;', '}', '',
  'function label() {', '  return "label";', '}', '', 'function count() {', '  return 0;', '}',
  '', 'if (format(" 1 ") !== "A1" || count() < 0) throw Error("contract");', '',
].join('\n');

async function fixture(t, edits) {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const repo = makeRepo(path.join(temp, 'repo'));
  fs.writeFileSync(path.join(repo, file), original);
  gitIn(repo, 'add', file);
  gitIn(repo, 'commit', '-qm', 'common ancestor');
  const base = gitIn(repo, 'rev-parse', 'HEAD');
  const addTree = (name) => {
    const dir = path.join(temp, name);
    gitIn(repo, 'worktree', 'add', '--detach', dir, base);
    return dir;
  };
  const sources = [];
  for (const [i, edit] of edits.entries()) {
    const cwd = addTree('writer-' + i);
    fs.writeFileSync(path.join(cwd, file), edit(original));
    if (i === 0) {
      gitIn(cwd, 'add', file);
      gitIn(cwd, 'commit', '-qm', 'exact source commit');
    }
    sources.push({ cwd, id: 'writer-' + i, base, writePaths: [file], tree: (await gitIdentity(cwd)).tree,
      ...await candidateEvidence(cwd) });
  }
  const opts = { repo, base, sources, reconcile: true, exclude: [], allowCommits: true };
  const captured = await collectIntegration(opts);
  const target = addTree('integration');
  const outcome = await reconcileIntegration(target, base, captured);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), base);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
  for (const [index, source] of sources.entries()) {
    assert.equal((await candidateEvidence(source.cwd)).fingerprint, source.fingerprint);
    assert.equal(outcome.contributors[index].head, source.head);
    if (index === 0) assert.equal(outcome.contributors[index].snapshot, source.head);
    assert.equal(gitIn(repo, 'show', outcome.contributors[index].snapshot + ':' + file), edits[index](original).trim());
  }
  assert.equal(gitIn(target, 'branch', '--show-current'), '');
  assert.equal(gitIn(target, 'rev-parse', 'HEAD'), outcome.head);
  const readTarget = async () => collectIntegration({ ...opts, sources: [
    { cwd: target, id: 'integration', base, tree: (await gitIdentity(target)).tree, writePaths: [file], ...await candidateEvidence(target) },
  ] });
  return { outcome, target, captured, readTarget, addTree, repo };
}

test('three independent worktrees can edit two lines of one TypeScript method and a second method', async (t) => {
  const { outcome, target, readTarget, addTree } = await fixture(t, [
    (s) => s.replace('value.trim()', 'value.trimStart().trimEnd()'),
    (s) => s.replace('prefix + c', 'prefix.concat(c)'),
    (s) => s.replace('return 0', 'return 1'),
  ]);
  assert.equal(outcome.kind, 'merged');
  assert.deepEqual(outcome.hunks.map((part) => part.ranges[0]), [
    { start: 4, count: 1 }, { start: 7, count: 1 }, { start: 15, count: 1 },
  ]);
  assert.equal(outcome.contributors.length, 3);
  assert.equal(spawnSync(process.execPath, [file], { windowsHide: true, cwd: target }).status, 0);
  const child = addTree('dependent');
  await applyIntegration(child, (await readTarget()).changes);
  assert.equal(fs.readFileSync(path.join(child, file), 'utf8'), fs.readFileSync(path.join(target, file), 'utf8'));
});

test('same hunk and different changes produce a repairable conflict with all three source snapshots', async (t) => {
  const { outcome, target, readTarget } = await fixture(t, [
    (s) => s.replace('return 0', 'return 1'), (s) => s.replace('return 0', 'return 2'),
    (s) => s.replace('"label"', '"count"'),
  ]);
  assert.equal(outcome.kind, 'text_conflict');
  assert.deepEqual(outcome.conflicts, [file]);
  let pendingHead;
  const seal = async () => sealIntegration(target, outcome, await candidateEvidence(target), (await readTarget()).changes, [], 2, (pending) => { pendingHead = pending; });
  await assert.rejects(seal, /конфликт/);
  fs.writeFileSync(path.join(target, file), original.replace('return 0', 'return 1 + 2').replace('"label"', '"count"'));
  const repaired = await seal();
  assert.notEqual(repaired, outcome.head);
  assert.equal(gitIn(target, 'status', '--porcelain'), '');
  assert.equal(gitIn(target, 'rev-parse', repaired + '^'), outcome.head);
  assert.equal(await completedRepair(target, { outcome, pendingHead }), true);
  assert.equal(await completedRepair(target, { outcome, pendingHead: { ...pendingHead, from: 'stale' } }), false);
  fs.writeFileSync(path.join(target, file), original.replace('return 0', 'return 4'));
  await assert.rejects(async () => sealIntegration(target, { ...outcome, head: repaired, kind: 'merged', repairs: 1 },
    await candidateEvidence(target), (await readTarget()).changes, [], 1), /Исчерпаны/);
  assert.equal(gitIn(target, 'rev-parse', 'HEAD'), repaired);
});

test('identical edits in two independent commits coalesce once', async (t) => {
  const edit = (s) => s.replace('return 0', 'return 2');
  const { outcome, target, captured, repo } = await fixture(t, [edit, edit]);
  assert.equal(outcome.kind, 'identical_edits');
  assert.deepEqual(outcome.conflicts, []);
  assert.equal(fs.readFileSync(path.join(target, file), 'utf8'), edit(original));
  const integration = { base: outcome.base, cwd: target, outcome, phase: 'prepared', commandDigest: 'command',
    sources: captured.parts.map(({ source }) => source) };
  const recover = () => recoverPreparedIntegration({ repo, integration, exclude: [], allowCommits: true });
  assert.equal(await recover(), true);
  integration.phase = 'checking';
  assert.equal(await recover(), false);
  integration.phase = 'checked';
  integration.initialCheck = { ...await candidateEvidence(target), commandDigest: 'command' };
  assert.equal(await recover(), true);
  integration.initialCheck.fingerprint = 'stale';
  assert.equal(await recover(), false);
  const author = integration.sources[0];
  gitIn(repo, 'branch', 'release/integration-test', author.head);
  const verifyRelease = () => collectIntegration({ repo, base: author.head, baseRef: 'release/integration-test',
    sources: [{ ...author, base: author.head }], exclude: [], allowCommits: false });
  assert.deepEqual((await verifyRelease()).changes, []);
  gitIn(repo, 'update-ref', 'refs/heads/release/integration-test', outcome.base, author.head);
  await assert.rejects(verifyRelease, /изменился/);
  gitIn(repo, 'checkout', '--detach', outcome.base);
  await assert.rejects(reconcileIntegration(repo, outcome.base, captured), /отдельное дерево/);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), outcome.base);
});

test('textually clean candidate can fail a combined functional contract that passes separately', async (t) => {
  const { outcome, target, captured } = await fixture(t, [
    (s) => s.replace('return 0', 'return 1'),
    (s) => s.replace('count() < 0', 'count() !== 0'),
  ]);
  assert.equal(outcome.kind, 'merged');
  for (const { source } of captured.parts) assert.equal(spawnSync(process.execPath, [file], { windowsHide: true, cwd: source.cwd }).status, 0);
  assert.equal(spawnSync(process.execPath, [file], { windowsHide: true, cwd: target }).status, 1);
});

test('incompatible assertions require accepted observed equality contracts for the exact same requirement and input', () => {
  const author = (id, value) => ({ id, requirementIds: ['limit'], candidate: { fingerprint: id }, verification: { passed: true, candidate: { fingerprint: id },
    items: [{ observations: [{ key: id, observation: 'obs-' + id }] }],
    probes: { [id]: { key: id, requirementId: 'coverage:limit', requirementKey: 'same-rule', tool: 'read', selector: 'same-input',
      expect: { path: ['limit'], op: 'equals', value } } } } });
  const a = author('a', 1);
  const b = author('b', 2);
  assert.equal(incompatibleIntegrationAssertions([a, b]).length, 2);
  assert.deepEqual(incompatibleIntegrationAssertions([a, author('b', 1)]), []);
  b.verification.items = [];
  assert.deepEqual(incompatibleIntegrationAssertions([a, b]), []);
});
