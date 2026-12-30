import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveExternalSdd } from '../server/external-sdd.js';
import { installOpenSpecFixture } from './fixtures/synthetic-openspec.js';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { createOrchestration } from '../server/orchestration.js';
import { canCallTool } from '../server/orchestration-policy.js';
import { createTasks } from '../server/tasks.js';
import { originalExternalSdd, prepareTextWorkflow } from '../server/workflow-intent.js';

const change = 'sample-change';
const repository = 'fixture-specs';
const base = 'openspec/changes/' + change;
const prompt = (revision, repo = repository) =>
  'По ITEM-12 проверь данные в PR 8 и 9 по исходной задаче и SDD ' + change + ' из ' + repo + ' на ' + revision +
  '. Доработай при необходимости. Оставь правки локально. Сохрани изменения PR 7.';

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'external-sdd-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'specs');
  await fs.mkdir(root);
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  const write = async (dir, rel, text) => {
    const file = path.join(dir, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, 'utf8');
  };
  git('init', '-q', '-b', 'develop', '--object-format=sha1');
  git('config', 'core.autocrlf', 'false');
  const writeChange = (rel, text) => write(root, base + '/' + rel, text);
  await writeChange('.openspec.yaml', 'schema: spec-driven\ncreated: 2026-01-01\n');
  await writeChange('proposal.md', '# Proposal\n');
  await writeChange('design.md', '# Design\n');
  await writeChange('tasks.md', '- [ ] Preserve historical order\n');
  await writeChange('specs/sample/spec.md', '# Specification\n');
  await write(root, 'unrelated.txt', 'private fixture data\n');
  git('add', '.');
  git('commit', '-qm', 'historical bundle');
  const commit = git('rev-parse', 'HEAD');
  const project = { id: 'specs', isGit: true, path: root, name: repository };
  const read = (suffix = commit.slice(0, 7), projects = [project]) =>
    resolveExternalSdd({ repository, change, commitPrefix: suffix }, projects, 'source-msg');
  const advance = async () => {
    await writeChange('tasks.md', '- [ ] Current branch has different order\n');
    git('add', '.');
    git('commit', '-qm', 'different current bundle');
  };
  return { tmp, root, project, commit, git, write, writeChange, read, advance };
}

test('external intent requires a literal single registered name and a SHA-shaped argument', () => {
  assert.deepEqual(originalExternalSdd(prompt('aBcD123')), { change, external: true, repository, commitPrefix: 'abcd123' });
  assert.deepEqual(originalExternalSdd(prompt('aBcD123', 'sample-sdd')), { change, external: true, repository: 'sample-sdd', commitPrefix: 'abcd123' });
  for (const text of [
    prompt('abcdef'), prompt('main'), prompt('abcdef1~1'), prompt('abcdef1 or 123abcd'),
    prompt('abcdef1 «или 123abcd»'), prompt('abcdef1', '../fixture-specs'),
    prompt('abcdef1', 'user/fixture-specs'), prompt('abcdef1') + ' SDD alternate из other на 123abcd.',
  ]) {
    assert.equal(originalExternalSdd(text)?.external, true, text);
    assert.equal(originalExternalSdd(text)?.commitPrefix, undefined, text);
  }
});

test('historical bytes are pinned independently of the current same-name folder and reads preserve Git state', async t => {
  const f = await fixture(t);
  const physical = await f.read();
  assert.equal(physical.externalSdd.source, 'worktree');
  assert.equal(physical.externalSdd.commit, f.commit);
  assert.equal(physical.artifacts.length, 4);
  await f.writeChange('extra.txt', 'untracked extra file');
  assert.equal((await f.read()).externalSdd.source, 'git-object');
  await f.advance();
  const head = f.git('rev-parse', 'HEAD');
  const status = f.git('status', '--porcelain');
  const historical = await f.read();
  assert.equal(historical.externalSdd.source, 'git-object');
  assert.equal(historical.externalSdd.digest, physical.externalSdd.digest);
  assert.deepEqual(historical.artifacts, physical.artifacts);
  assert.ok(historical.artifacts.some(item => item.text.includes('historical order')));
  assert.equal(f.git('rev-parse', 'HEAD'), head);
  assert.equal(f.git('status', '--porcelain'), status);
});

test('external SDD reading ignores project schema and custom settings without loading them as instructions', async t => {
  const f = await fixture(t);
  f.git('rm', '-q', base + '/.openspec.yaml');
  const readWith = async text => {
    await f.write(f.root, 'openspec/config.yaml', text);
    f.git('add', '.');
    f.git('commit', '-qm', 'configuration');
    return f.read(f.git('rev-parse', 'HEAD'));
  };
  const valid = ['schema: spec-driven # standard', 'context: |', '  Project overview.', '  schema: literal text',
    'rules:', '  proposal:', '    - Include a reference.', '  tasks:', '    - Verify the result.', ''].join('\r\n');
  const result = await readWith(valid);
  assert.equal(result.artifacts.length, 4);
  assert.doesNotMatch(JSON.stringify(result), /Project overview|Include a reference/);
  await f.write(f.root, 'openspec/schemas/project/schema.yaml', 'name: project\n');
  await f.write(f.root, 'openspec/config.yml', 'extension: extra\n');
  const project = await readWith('schema: project\ncustom: true\nx-team: ' + 'x'.repeat(90_000));
  assert.deepEqual(project.artifacts, result.artifacts);
  assert.notEqual(project.externalSdd.commit, result.externalSdd.commit);
  assert.notEqual(project.externalSdd.digest, result.externalSdd.digest);
  await f.writeChange('.openspec.yaml', 'schema: project\nx-team: local metadata\n');
  const custom = await readWith('unrelated: true\n');
  assert.deepEqual(custom.artifacts, result.artifacts);
  assert.doesNotMatch(JSON.stringify(custom), /local metadata/);
});

test('a pinned external fork uses the CLI inventory, rejects incomplete and extra files and ignores working-copy changes', async t => {
  const f = await fixture(t);
  const schema = 'team-work';
  const outputsById = { proposal: 'brief/overview.md', specs: 'contracts/**/*.md', design: 'choices.md', tasks: 'steps.md' };
  const cli = installOpenSpecFixture(path.join(f.tmp, 'trusted'), { schema, outputsById });
  const old = process.env.PATH;
  t.after(() => { process.env.PATH = old; });
  process.env.PATH = cli.bin + path.delimiter + old;
  await f.writeChange('.openspec.yaml', 'schema: ' + schema + '\n');
  await f.write(f.root, 'openspec/schemas/' + schema + '/schema.yaml', 'name: team-work\n# private schema note\n');
  f.git('rm', '-qr', base + '/specs');
  f.git('rm', '-q', ...['design', 'tasks', 'proposal'].map(name => base + '/' + name + '.md'));
  await f.writeChange('brief/overview.md', 'Goal');
  await f.writeChange('contracts/v1/flow.md', '## Specification');
  await f.writeChange('choices.md', 'Decision');
  const commit = () => { f.git('add', '.'); f.git('commit', '-qm', 'fork'); return f.git('rev-parse', 'HEAD'); };
  await assert.rejects(f.read(commit()), { status: 409 });
  await f.writeChange('steps.md', '- [ ] Check scope');
  const pinned = commit();
  const result = await f.read(pinned);
  assert.equal(result.externalSdd.schemaName, schema);
  assert.equal(result.externalSdd.source, 'worktree');
  assert.deepEqual(result.artifacts.map(a => a.path).sort(),
    ['brief/overview.md', 'choices.md', 'contracts/v1/flow.md', 'steps.md'].map(n => base + '/' + n));
  assert.doesNotMatch(JSON.stringify(result), /private schema note/);
  await f.writeChange('outside.md', 'unrelated');
  await assert.rejects(f.read(commit()), { status: 409 });
  const past = await f.read(pinned);
  assert.equal(past.externalSdd.source, 'git-object');
  assert.equal(past.externalSdd.digest, result.externalSdd.digest);
  assert.deepEqual(past.artifacts, result.artifacts);
  const calls = (await fs.readFile(cli.calls, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(calls.length >= 4 && calls.every(a => a[0] === 'status'), 'historical input must never run a workflow');
});

test('source rejects aliases, replacement objects, non-commits and out-of-scope artifact types', async t => {
  const f = await fixture(t);
  await assert.rejects(f.read(f.commit, [f.project, { ...f.project, id: 'duplicate', name: repository.toUpperCase() }]), /уникальное/);
  await assert.rejects(f.read(f.commit, []), /уникальное/);
  await assert.rejects(f.read(f.commit.slice(0, 6)), /длиной/);
  const blob = f.git('rev-parse', f.commit + ':' + base + '/tasks.md');
  await assert.rejects(f.read(blob), /коммит/);
  // These SHA-1 blobs share a seven-character prefix, but neither object ID is a ref.
  await f.write(f.tmp, 'collision-a', 'synthetic-object-7885');
  await f.write(f.tmp, 'collision-b', 'synthetic-object-10333');
  f.git('hash-object', '-w', path.join(f.tmp, 'collision-a'), path.join(f.tmp, 'collision-b'));
  assert.equal(f.git('rev-parse', '--disambiguate=e747d56').split('\n').length, 2);
  await assert.rejects(f.read('e747d56'), /однозначно/);
  f.git('branch', 'abcdef1');
  await assert.rejects(f.read('abcdef1'), /коммит/);
  await f.advance();
  f.git('replace', f.commit, f.git('rev-parse', 'HEAD'));
  assert.ok((await f.read()).artifacts.some(item => item.text.includes('historical order')));
  await f.writeChange('.openspec.yaml', 'schema: custom\n');
  f.git('add', '.');
  f.git('update-index', '--cacheinfo', '120000,' + blob + ',' + base + '/tasks.md');
  f.git('commit', '-qm', 'symlink data');
  await assert.rejects(f.read(f.git('rev-parse', 'HEAD')), /обычные текстовые/);
});

test('source rejects incomplete, extra and over-limit historical content', async t => {
  const f = await fixture(t);
  await f.writeChange('unrelated.txt', 'unapproved');
  f.git('add', '.');
  f.git('commit', '-qm', 'unapproved file');
  await assert.rejects(f.read(f.git('rev-parse', 'HEAD')), /полный стандартный/);
  f.git('rm', '-q', base + '/unrelated.txt', base + '/design.md');
  f.git('commit', '-qm', 'missing design');
  await assert.rejects(f.read(f.git('rev-parse', 'HEAD')), /полный стандартный/);
  await f.writeChange('design.md', 'a'.repeat(256 * 1024 + 1));
  f.git('add', '.');
  f.git('commit', '-qm', 'oversized design');
  await assert.rejects(f.read(f.git('rev-parse', 'HEAD')), /лимит/);
});

test('a shared-folder implementation can read a registered branch without checkout or changing the approved revision', async t => {
  const f = await fixture(t);
  f.git('branch', 'feature/request-1', f.commit);
  await f.advance();
  const current = f.git('rev-parse', 'HEAD');
  const request = 'Реализуй код по существующему SDD из карточки';
  const owner = { id: 'lead', agent: 'fixture', role: 'coordinator', atRoot: true, cwd: f.tmp,
    workflow: { harness: true, intent: 'implement-sdd' } };
  const messages = [{ id: 'request', kind: 'user', from: 'user', text: request, queueId: 'original' }];
  const target = { id: 'app', name: 'app', path: path.join(f.tmp, 'app'), isGit: true };
  await fs.mkdir(target.path);
  const config = { agents: { fixture: { launcher: 'gigacode', userSettingsPath: path.join(f.tmp, 'absent') } } };
  const flow = createNativeWorkflow({ store: { db: {}, commitDb() {} }, config, workspaces: () => [target, f.project],
    sessions: { messages: () => messages, update: (_, patch) => Object.assign(owner, patch) }, taskFor: () => null, checkFor: () => null });
  await flow.beginTurn(owner, [{ id: 'original', from: 'user', text: request }]);
  const prepare = revision => flow.prepare(owner, { workspaceIds: [target.id], criteria: ['Preserve order'],
    sources: [{ kind: 'sdd', workspaceId: f.project.id, path: base + '/tasks.md', revision }] });
  for (const bad of ['--help', 'HEAD~1', 'refs/heads/../HEAD', 'refs/heads/not-present']) {
    await assert.rejects(prepare(bad), { status: 409 });
  }
  const prepared = await prepare('refs/heads/feature/request-1');
  assert.equal(prepared.externalSdd.commit, f.commit);
  assert.equal(prepared.externalSddArtifacts.length, 4);
  assert.equal(f.git('rev-parse', 'HEAD'), current);
  assert.equal(f.git('status', '--porcelain'), '');
  f.git('branch', '-f', 'feature/request-1', current);
  await assert.rejects(flow.readExternalSdd(owner), /изменил/);
});

test('workflow pins the initial external claim and runs installed verification on the implementation tree', async t => {
  const f = await fixture(t);
  await f.advance();
  const cwd = path.join(f.tmp, 'implementation');
  const installed = path.join(f.tmp, 'installed');
  await f.write(cwd, base + '/tasks.md', '- [ ] Unrelated implementation namesake\n');
  await f.write(cwd, '.gigacode/commands/opsx-verify.md', 'wrong working-tree procedure');
  await f.write(f.root, '.gigacode/commands/opsx-verify.md', 'wrong specs procedure');
  await f.write(installed, 'opsx-verify.md', 'node check.mjs sample-change\n');
  const config = { defaultAgent: 'fixture', agents: { fixture: { launcher: 'gigacode', commandsDir: installed,
    userHooks: false, userSettingsPath: path.join(cwd, 'absent') } } };
  const request = prompt(f.commit.slice(0, 9));
  const messages = [{ id: 'source-msg', kind: 'user', from: 'user', text: request, queueId: 'original' }];
  const workflow = prepareTextWorkflow({ config, opts: {}, cwd, text: request, workspaces: [] }).workflow;
  const owner = { id: 'writer', workspaceId: 'implementation', agent: 'fixture', cwd, workflow };
  const workspaces = [{ id: 'implementation', path: cwd, isGit: false }, f.project];
  const flow = createNativeWorkflow({ store: { db: {}, commitDb() {} }, config, workspaces: () => workspaces,
    sessions: { messages: () => messages, update: (_, patch) => Object.assign(owner, patch) }, taskFor: () => null, checkFor: () => null });
  await flow.beginTurn(owner, [{ id: 'original', from: 'user', text: request }]);
  const args = { criteria: ['Preserve order'], sources: [] };
  await assert.rejects(flow.prepare(owner, { ...args, sources: [{ kind: 'sdd', path: base + '/tasks.md' }] }), /другой обязательный/);
  const prepared = await flow.prepare(owner, args);
  assert.equal(prepared.externalSdd.commit, f.commit);
  assert.equal(prepared.externalSdd.sourceMessageId, 'source-msg');
  assert.equal(prepared.externalSdd.source, 'git-object');
  assert.ok(prepared.requirements.some(item => item.text === 'Preserve historical order'));
  assert.ok(!JSON.stringify(prepared).includes('Unrelated implementation namesake'));
  const exported = await flow.readExternalSdd(owner);
  assert.deepEqual(exported.externalSdd, prepared.externalSdd);
  assert.deepEqual(exported.artifacts, prepared.externalSddArtifacts);
  await assert.rejects(flow.beginVerify(owner), /независимого ревью/);
  const ids = prepared.requirements.map(({ id }) => id);
  for (let index = 0; index < flow.state(owner).reviewCount; index++) {
    await flow.beginReview(owner);
    await flow.acceptReview(owner, ids, () => ({
      id: 'reviewer-' + index, observed: true, family: 'family-' + index, providerSession: 'provider-' + index,
    }));
  }
  const attempt = await flow.beginVerify(owner);
  assert.equal(attempt.method, 'installed');
  assert.equal(attempt.candidate.cwd, cwd);
  assert.equal(attempt.resource.file, path.join(installed, 'opsx-verify.md'));
  assert.equal(attempt.externalSdd.digest, exported.externalSdd.digest);
  await assert.rejects(flow.readyToFinish(owner), { status: 409 });
  const verifier = { id: 'verifier', cwd, turnCount: 1, mcpLease: { id: 'verify-lease' } };
  flow.bindVerifier(owner, attempt.id, verifier.id);
  flow.verifierMethod(owner, { id: attempt.id, name: 'opsx-verify', phase: 'completion' }, verifier);
  const input = { command: 'node check.mjs sample-change' };
  for (const id of ids) {
    flow.expect(owner, { id: attempt.id, requirementId: id, tool: 'run_shell_command', input,
      expect: { path: ['output'], op: 'contains', value: 'order confirmed' } }, verifier);
  }
  messages.push({ id: 'implementation-check', kind: 'tool', sessionId: verifier.id, turn: verifier.turnCount, at: Date.now(),
    tool: { name: 'run_shell_command', status: 'ok', evidenceLease: verifier.mcpLease.id, input,
      output: JSON.stringify({ type: 'shell_result', version: 1, directory: cwd,
        exitCode: 0, outcome: 'completed', truncated: false, output: 'order confirmed' }) } });
  const report = { id: attempt.id, outcome: 'passed', findings: [],
    items: ids.map(id => ({ id, evidence: ['implementation-check'] })) };
  assert.equal((await flow.verify(owner, report, verifier)).trust, 'observed-verify');
  assert.equal((await flow.readyToFinish(owner)).verification.implementationVerifier, verifier.id);
  await f.write(cwd, 'changed.txt', 'changed implementation');
  await assert.rejects(flow.readyToFinish(owner), /Снимок изменился/);
  messages[0].text = prompt('abcdef1');
  await assert.rejects(flow.readExternalSdd(owner), /исходном поручении/);
});

test('assigned blind reviewers and installed verifiers read the historical SDD for two independent targets', async t => {
  const f = await fixture(t);
  t.mock.method(os, 'homedir', () => f.tmp);
  const marker = 'Fixture artifact text must only appear on explicit read.';
  await f.writeChange('design.md', '# Design\n' + marker + '\n');
  f.git('add', '.');
  f.git('commit', '-qm', 'historical design');
  const commit = f.git('rev-parse', 'HEAD');
  await f.advance();
  const install = path.join(f.tmp, 'installed');
  const command = 'node check.mjs';
  await f.write(install, 'opsx-verify.md', command + '\n');
  const root = path.join(f.tmp, 'implementation');
  await fs.mkdir(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const chunk = text => 'data ' + Buffer.byteLength(text) + '\n' + text + '\n';
  const revisions = [
    ['main', null, { [base + '/design.md']: 'Local namesake\n',
      'check.mjs': 'import fs from "node:fs"; const value = fs.readFileSync("result.txt", "utf8").trim(); if (!/^ordered [ab]$/.test(value)) process.exit(1); console.log(value);\n' }],
    ['base-a', 1, { 'target.txt': 'a\n' }],
    ['base-b', 1, { 'target.txt': 'b\n' }],
    ['patch-a', 2, { 'result.txt': 'ordered a\n' }],
    ['patch-b', 3, { 'result.txt': 'ordered b\n' }],
    ['other', 1, { 'result.txt': 'untouched\n' }],
  ];
  execFileSync('git', ['fast-import', '--quiet'], { cwd: root, input: revisions.map(([ref, parent, files], i) =>
    'commit refs/heads/' + ref + '\nmark :' + (i + 1) + '\ncommitter Fixture <fixture@invalid> 1700000000 +0000\n' +
    chunk(ref) + (parent ? 'from :' + parent + '\n' : '') +
    Object.entries(files).map(([file, body]) => 'M 100644 inline ' + file + '\n' + chunk(body)).join('') + '\n'
  ).join('') + 'done\n' });
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const originalRefs = refs();
  const workspaces = [{ id: 'implementation', path: root, isGit: true }, f.project];
  const config = { defaultAgent: 'fixture', agents: { fixture: { launcher: 'gigacode', commandsDir: install,
    userHooks: false, userSettingsPath: path.join(f.tmp, 'absent'), settings: { agents: { modelGrades: { review: 'Review-Fixture' } } } } } };
  const store = { dataDir: f.tmp, db: { workspaces, sessions: [], tasks: [], seq: { task: 0 } }, commitDb() {}, save() {} };
  const bus = { send() {} };
  const tasks = createTasks({ store, bus });
  const actors = new Map();
  const messages = new Map();
  const delivered = new Map();
  const activeLeases = new Map();
  const sessions = {
    hooks: {}, find: id => actors.get(id), get: id => actors.get(id), messages: id => messages.get(id),
    children: id => [...actors.values()].filter(actor => actor.parentId === id),
    modelsFor: () => ({ ensureFresh() {}, known: () => new Set(['Review-Fixture']) }),
    mcpAttempt: id => activeLeases.get(id), isRunning: id => activeLeases.has(id),
    update: (id, patch) => Object.assign(actors.get(id), patch),
    create: async input => {
      const actor = { ...input, id: 'child-' + actors.size, status: 'idle', turnCount: 0 };
      actors.set(actor.id, actor);
      messages.set(actor.id, []);
      return actor;
    },
    deliver: (id, message) => delivered.set(id, message.text),
    flag() {},
    setStatus: (id, status) => { actors.get(id).status = status; },
  };
  const api = createOrchestration({ config, store, bus, tasks, sessions });
  t.after(() => api.closeWaits());
  const call = (actor, name, args) => {
    const lease = activeLeases.get(actor.id);
    return api.call(name, args, actor.id, true, () => !!lease && activeLeases.get(actor.id) === lease);
  };
  function enter(actor) {
    actor.turnCount++;
    Object.assign(actor, { status: 'running', externalSessionId: 'provider-' + actor.id,
      cliModel: actor.parentId ? 'Review-Fixture' : 'Writer-Fixture', cliModelTurn: actor.turnCount, mcpLease: { id: 'lease-' + actor.id } });
    activeLeases.set(actor.id, actor.mcpLease);
    return actor;
  }
  const runs = [];
  for (const suffix of ['a', 'b']) {
    const cwd = path.join(f.tmp, 'checkout-' + suffix);
    const head = git('rev-parse', 'patch-' + suffix);
    git('merge-base', '--is-ancestor', 'base-' + suffix, head);
    git('worktree', 'add', '-q', '--detach', cwd, head);
    const request = prompt(commit.slice(0, 12));
    const workflow = prepareTextWorkflow({ config, opts: {}, cwd, text: request, workspaces: [] }).workflow;
    const owner = await sessions.create({ kind: 'chat', role: 'solo', title: suffix, agent: 'fixture', cwd, workspaceId: 'implementation', workflow });
    const user = { id: 'source-' + suffix, queueId: 'queue-' + suffix, kind: 'user', from: 'user', text: request };
    messages.get(owner.id).push(user);
    enter(owner);
    await sessions.hooks.nativeBeginTurn(owner, [{ ...user, id: user.queueId }]);
    const prepared = await call(owner, 'workflow_prepare', { sources: [], criteria: ['Preserve order'] });
    assert.equal(prepared.externalSdd.commit, commit);
    assert.equal((await call(owner, 'workflow_begin_verify', {})).phase, 'reviewing');
    const review = tasks.get(owner.taskId).review;
    const reviewer = enter(actors.get(review.reviewerSessionId));
    assert.equal(reviewer.blindReview, true);
    runs.push({ owner, head, suffix, prepared, review, reviewer });
  }
  const artifactPath = base + '/design.md';
  const design = '# Design\n' + marker + '\n';
  function input(run, attempt) {
    return { attempt, sourceDigest: run.prepared.externalSdd.digest, path: artifactPath };
  }
  const [a, b] = runs;
  assert.notEqual(a.head, b.head);
  assert.equal(a.prepared.externalSdd.digest, b.prepared.externalSdd.digest);
  for (const [run, other] of [[a, b], [b, a]]) {
    await assert.rejects(call(other.reviewer, 'sdd_read', input(run, run.review.attempt)), { status: 409 });
  }
  async function readBundle(actor, args, prepared) {
    for (const { path, text } of prepared.externalSddArtifacts) {
      assert.ok(delivered.get(actor.id).includes(path));
      const { content, commit: sha, trust } = await call(actor, 'sdd_read', { ...args, path });
      assert.equal(content, text);
      assert.equal(sha, commit);
      assert.equal(trust, 'requirements-data');
    }
  }
  for (const run of runs) {
    const { owner, reviewer, review, prepared } = run;
    const args = input(run, review.attempt);
    assert.match(delivered.get(reviewer.id), /sdd_read/);
    assert.ok(delivered.get(reviewer.id).includes(commit));
    assert.ok(!delivered.get(reviewer.id).includes(marker) && !delivered.get(reviewer.id).includes(f.root));
    assert.equal(canCallTool('sdd_read', reviewer), true);
    await readBundle(reviewer, args, prepared);
    await assert.rejects(call(owner, 'sdd_read', args), { status: 403 });
    await assert.rejects(api.call('sdd_read', args, reviewer.id), { status: 403 });
    const criteria = prepared.requirements.map(({ id }) => id);
    const reviewed = await call(reviewer, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [],
      summary: 'Reviewed separately', criteria, reviewAttempt: review.attempt });
    assert.equal(reviewed.verificationPending, true, JSON.stringify(reviewed));
    const started = await call(owner, 'workflow_begin_verify', {});
    assert.equal(started.method, 'installed');
    run.verifier = enter(actors.get(started.verifierSessionId));
    run.verify = input(run, started.id);
    reviewer.status = 'running';
    await assert.rejects(call(reviewer, 'sdd_read', args), { status: 409 });
    reviewer.status = 'done';
    assert.match(delivered.get(run.verifier.id), /opsx-verify/);
    assert.ok(delivered.get(run.verifier.id).includes(run.head) && !delivered.get(run.verifier.id).includes(marker));
  }
  for (const [run, other] of [[a, b], [b, a]]) {
    await assert.rejects(call(other.verifier, 'sdd_read', run.verify), { status: 409 });
  }
  for (const [run, other] of [[a, b], [b, a]]) {
    const { verifier, verify, owner, prepared, suffix } = run;
    const result = await call(verifier, 'sdd_read', verify);
    assert.deepEqual(result, { path: artifactPath, digest: prepared.externalSdd.artifacts.find(x => x.path === artifactPath).sha256,
      sourceDigest: verify.sourceDigest, commit, trust: 'requirements-data', content: design });
    await readBundle(verifier, verify, prepared);
    let authorizationChecks = 0;
    await assert.rejects(api.call('sdd_read', verify, verifier.id, true, () => ++authorizationChecks < 3), { status: 403 });
    for (const patch of [{ sourceDigest: undefined }, { sourceDigest: 'a'.repeat(64) },
      { path: 'design.md' }, { path: '../unrelated.txt' }, { path: path.join(f.root, artifactPath) },
      { path: base + '/.openspec.yaml' }, { attempt: run.review.attempt }]) {
      const args = { ...verify, ...patch };
      if (args.sourceDigest === undefined) delete args.sourceDigest;
      await assert.rejects(call(verifier, 'sdd_read', args), { status: 409 });
    }
    activeLeases.delete(verifier.id);
    await assert.rejects(api.call('sdd_read', verify, verifier.id, true, () => true), { status: 403 });
    activeLeases.set(verifier.id, verifier.mcpLease);
    f.project.path = root;
    await assert.rejects(call(verifier, 'sdd_read', verify), { status: 409 });
    f.project.path = f.root;
    const task = tasks.get(owner.taskId);
    tasks.update(task.id, { assigneeSessionId: other.owner.id }, 'harness');
    await assert.rejects(call(verifier, 'sdd_read', verify), { status: 409 });
    tasks.update(task.id, { assigneeSessionId: owner.id }, 'harness');
    const drift = path.join(owner.cwd, 'drift.txt');
    await fs.writeFile(drift, 'changed implementation\n');
    await assert.rejects(call(verifier, 'sdd_read', verify), { status: 409 });
    await fs.rm(drift);
    const loaded = await call(verifier, 'workflow_skill', { phase: 'completion', name: 'opsx-verify' });
    assert.equal(loaded.found, true);
    const probe = { tool: 'run_shell_command', input: { command } };
    const ids = prepared.requirements.map(({ id }) => id);
    for (const requirementId of ids) await call(verifier, 'workflow_expect', { id: verify.attempt, requirementId, ...probe,
      expect: { path: ['output'], op: 'contains', value: 'ordered ' + suffix } });
    const output = execFileSync(process.execPath, ['check.mjs'], { cwd: verifier.cwd, encoding: 'utf8' }).trim();
    const observation = 'check-' + suffix;
    messages.get(verifier.id).push({ id: observation, kind: 'tool', sessionId: verifier.id, turn: verifier.turnCount, at: Date.now(),
      tool: { name: probe.tool, status: 'ok', evidenceLease: verifier.mcpLease.id, input: probe.input,
        output: JSON.stringify({ type: 'shell_result', version: 1, directory: verifier.cwd,
          exitCode: 0, outcome: 'completed', truncated: false, output }) } });
    const verified = await call(verifier, 'workflow_verify_report', { id: verify.attempt, outcome: 'passed', findings: [],
      items: ids.map(id => ({ id, evidence: [observation] })) });
    assert.equal(verified.trust, 'observed-verify');
    assert.equal(store.db.nativeWorkflows[owner.id].verification.candidate.head, run.head);
    await assert.rejects(call(verifier, 'sdd_read', verify), { status: 403 });
  }
  assert.equal(refs(), originalRefs);
});
