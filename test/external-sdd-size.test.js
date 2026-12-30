import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveExternalSdd } from '../server/external-sdd.js';
import { historicalSddLayout, inspectSddArtifacts, resolveSddArtifacts } from '../server/sdd-artifacts.js';
import { installOpenSpecFixture } from './fixtures/synthetic-openspec.js';

const change = 'sample-change';
const prefix = 'openspec/changes/' + change + '/';
const metadata = 'schema: spec-driven\ncreated: 2026-01-01\n';
const documents = ['proposal.md', 'design.md', 'tasks.md', 'specs/sample/spec.md'];
const limit = 256 * 1024;
const sha = text => createHash('sha256').update(text).digest('hex');

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-size-'));
  const previous = process.env.PATH;
  t.after(() => {
    process.env.PATH = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.PATH = installOpenSpecFixture(path.join(tmp, 'cli')).bin + path.delimiter + previous;
  const cwd = path.join(tmp, 'project');
  const write = (name, body) => {
    const file = path.join(cwd, prefix, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  write('.openspec.yaml', metadata);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  const commit = () => {
    git('add', '.');
    git('commit', '-qm', 'sample');
    return git('rev-parse', 'HEAD');
  };
  const project = { id: 'specs', isGit: true, name: 'specs', path: cwd };
  const read = (commitPrefix, referencePaths) =>
    resolveExternalSdd({ repository: project.name, change, commitPrefix, referencePaths }, [project], 'request');
  return { cwd, write, commit, read };
}

test('large UTF-8 documents retain their bytes and SHA in the worktree and historical Git', async t => {
  const { write, commit, read } = fixture(t);
  const design = 'я'.repeat(100124);
  const bodies = ['p'.repeat(41236), design, 't'.repeat(50000), 's'.repeat(50000)];
  documents.forEach((name, i) => write(name, bodies[i]));
  const revision = commit();
  const current = await read(revision);
  assert.equal(current.externalSdd.source, 'worktree');
  assert.ok(!('references' in current) && !('references' in current.externalSdd));
  assert.equal(current.externalSdd.artifacts.reduce((sum, item) => sum + item.size, 0), 341484);
  assert.deepEqual(current.externalSdd.artifacts.find(item => item.path === prefix + 'design.md'),
    { path: prefix + 'design.md', size: 200248, sha256: sha(design) });
  write('design.md', 'changed');
  commit();
  const past = await read(revision);
  assert.equal(past.externalSdd.source, 'git-object');
  assert.equal(past.externalSdd.digest, current.externalSdd.digest);
  assert.deepEqual(past.artifacts, current.artifacts);
  assert.equal(past.artifacts.find(item => item.path === prefix + 'design.md').text, design);
});

test('a pinned change accepts exactly 1 MiB including metadata and rejects one additional byte', async t => {
  const { write, commit, read } = fixture(t);
  for (const name of documents) write(name, 'x'.repeat(limit));
  write('tasks.md', 'x'.repeat(limit - metadata.length));
  const revision = commit();
  assert.equal((await read(revision)).artifacts.length, 4);
  await assert.rejects(read(revision, [documents[3]]), { status: 409 });
  write('tasks.md', 'x'.repeat(limit - metadata.length + 1));
  await assert.rejects(read(commit()), /лимит/);
});

test('a local CLI change enforces its combined byte limit across wildcard matches', async t => {
  const { cwd, write } = fixture(t);
  for (const name of documents) write(name, 'x'.repeat(limit));
  const plan = await resolveSddArtifacts({ cwd, changeId: change });
  assert.equal(inspectSddArtifacts(plan).complete, true);
  write('specs/extra/spec.md', 'x');
  assert.throws(() => inspectSddArtifacts(plan), /1 МиБ/);
  write('specs/extra/spec.md', Buffer.from([0xff]));
  write('tasks.md', 'task');
  assert.throws(() => inspectSddArtifacts(plan), /UTF-8/);
  write('specs/extra/spec.md', 'x\0y');
  assert.throws(() => inspectSddArtifacts(plan), /Нетекстовые/);
});

test('only an exact explicit choice binds supplemental Markdown separately from CLI requirements', async t => {
  const { write, commit, read } = fixture(t);
  for (const name of documents) write(name, name);
  const paths = ['appendix/flow.md', 'notes/v1/example.md'];
  for (const name of paths) write(name, 'reference ' + name);
  const revision = commit();
  await assert.rejects(read(revision), /workflow_prepare.*referencePaths.*appendix\/flow.md.*notes\/v1\/example.md/);
  const result = await read(revision, paths.toReversed());
  assert.deepEqual(result.artifacts.map(item => item.path).sort(), documents.map(name => prefix + name).sort());
  assert.deepEqual(result.references, paths.map(name => ({ path: prefix + name, text: 'reference ' + name })));
  assert.deepEqual(result.externalSdd.references, result.references.map(({ path, text }) => ({ path, sha256: sha(text), size: text.length })));
  write(paths[0], 'changed');
  const past = await read(revision, paths);
  assert.equal(past.externalSdd.source, 'git-object');
  assert.deepEqual(past.references, result.references);
  assert.equal(past.externalSdd.digest, result.externalSdd.digest);
  assert.notEqual((await read(commit(), paths)).externalSdd.digest, result.externalSdd.digest);
  write(paths[0], 'binary\0data');
  await assert.rejects(read(commit(), paths), /нетекстовые/);
});

test('supplemental selection cannot override required files, unsafe paths or inconsistent metadata', async t => {
  const { cwd } = fixture(t);
  const extra = 'notes/flow.md';
  const layout = (referencePaths, paths = [...documents, extra], data = metadata) =>
    historicalSddLayout({ cwd, changeId: change, paths, metadata: data, schemas: [], referencePaths });
  await assert.rejects(layout([], [...documents, extra]), /referencePaths/);
  await assert.rejects(layout([extra], [...documents, extra, 'notes/other.md']), /workflow_prepare.*notes\/other.md/);
  for (const selection of [[extra, extra], [extra, documents[3]], ['notes/Flow.md'], [extra, '../secret.md'], extra]) {
    await assert.rejects(layout(selection, [...documents, extra, 'notes/other.md']), error =>
      error.status === 409 && !error.message.includes('workflow_prepare'));
  }
  for (const name of ['outside.md', 'notes/.hidden.md', 'notes/secrets.md', 'archive/draft.md', 'notes/CON.md']) {
    await assert.rejects(layout([name], [...documents, name]), error => error.status === 409 && !error.message.includes('workflow_prepare'));
  }
  await assert.rejects(layout([extra], [...documents.slice(0, -1), extra]), { status: 409 });
  for (const data of ['schema: other\n', 'schema: other\nschema: spec-driven\n']) {
    await assert.rejects(layout([extra], undefined, data), { status: 409 });
  }
});
