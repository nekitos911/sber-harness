import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { reviewForChanges } from '../server/task-method.js';

function fixture(t, node = null, task = null) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'native-method-')));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: {
    test: 'node --test "test/*.test.js"', 'test:web': 'node --experimental-strip-types --test "web/src/**/*.test.ts"',
  } }));
  // Simulate Git observations and use real untracked files without a Git write or a running server.
  const files = new Set();
  const tracked = new Map();
  const head = new Map();
  const exec = t.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    assert.equal(command, 'git');
    assert.equal(options.cwd, cwd);
    const stats = [...tracked].map(([name, count]) => [count, head.has(name) ? 1 : 0, name].join('\t') + '\0').join('');
    const output = args.includes('--show-toplevel') ? cwd : args.includes('rev-parse') ? 'a'.repeat(40) :
      args.includes('cat-file') ? head.get(args.at(-1).slice('HEAD:'.length)) ?? '' :
      args.includes('diff') ? args.includes('--cached') ? '' : stats :
      args.includes('ls-files') ? [...files].map((name) => name + '\0').join('') :
      args.includes('status') ? [...files].map((name) => '?? ' + name + '\0').join('') +
        [...tracked.keys()].map((name) => ' M ' + name + '\0').join('') : assert.fail(args.join(' '));
    done(null, output, '');
  });
  syncBuiltinESMExports();
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
  function write(name, content) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), content);
    files.add(name);
  }
  const s = { id: 's', cwd, workspaceId: 'ws', workflow: { harness: true, intent: 'implement-description' } };
  const messages = [];
  const flow = createNativeWorkflow({
    store: { db: {}, commitDb() {} }, sessions: { messages: () => messages, update() {} },
    config: { agents: {} }, workspaces: () => [], taskFor: () => task, planNodeFor: () => node, checkFor: () => null,
  });
  const start = async (text = 'Исправь проверку роли. Уточнение «только документация» устарело.') => {
    const item = { id: 'm' + messages.length, from: 'user', text };
    messages.push({ ...item, kind: 'user', queueId: item.id });
    await flow.beginTurn(s, [item]);
    assert.ok(flow.state(s).baseline?.fingerprint);
  };
  const prepare = (extra = {}) => flow.prepare(s, { paths: ['README.md'], obvious: true, estimatedLines: 1,
    criteria: ['Сохранить роли'], sources: [], ...extra });
  function change(name, original, current) {
    head.set(name, original);
    tracked.set(name, 1);
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), current);
    return { path: name, status: 'M', x: ' ', y: 'M', added: 1, removed: 1 };
  }
  return { s, flow, write, tracked, change, start, prepare, state: () => flow.state(s) };
}

test('one verified config edit costs no automatic review even for a tracked task, checks stay required', async (t) => {
  const h = fixture(t);
  for (const [file, original, current] of [
    ['config.json', '{"cache":{"ttl":10}}', '{"cache":{"ttl":20}}'],
    ['app.yml', 'cache:\n  ttl: 30\n', 'cache:\n  ttl: 45\n'],
    ['application.properties', 'cache.ttl=42', 'cache.ttl=43'],
  ]) {
    const files = [h.change(file, original, current)];
    for (const taskRequirements of [true, false]) {
      const method = await reviewForChanges({ cwd: h.s.cwd, files, request: { taskRequirements, text: 'PROJ-103' } });
      assert.equal(method.reviewCount, 0, file);
      assert.deepEqual(method.checks.map(c => c.name), ['diff', 'config']);
      assert.deepEqual(method.skillsByPhase.review, []);
      assert.match(method.guidance.reviewReason, /конфигурац/);
    }
  }
});

test('a short diff cannot waive risk, a specification, uncertainty or explicit review', async (t) => {
  const h = fixture(t);
  const files = [h.change('settings.json', '{"ttl":3}', '{"ttl":4}')];
  const opts = { cwd: h.s.cwd, files, request: { obvious: true, taskRequirements: true } };
  for (const patch of [
    { requiredReview: true }, { requestedCrossReview: true }, { firstCritical: true },
    { request: { hasSpecification: true } }, { request: { mode: 'sdd' } }, { request: { ambiguous: true } }, { request: { defect: true } },
    { request: { obvious: false } }, { request: { independentTracks: 2 } }, { risks: ['public-contract'] },
    { existingProfile: 'STRICT' }, { paths: ['other.ts'] }, { files: [{ ...files[0], added: null }] },
    { files: [{ ...files[0], status: 'R' }] }, { files: [{ ...files[0], added: 21 }] }, { files: [{ ...files[0], x: 'M' }] },
  ]) assert.ok((await reviewForChanges({ ...opts, ...patch })).reviewCount > 0, JSON.stringify(patch));
  for (const [name, before, after, count] of [
    ['deploy/app-prod.yml', 'port: 1', 'port: 2', 1],
    ['permissions.json', '{"enabled":true}', '{"enabled":false}', 2],
    ['settings.json', '{"auth":{"enabled":true}}', '{"auth":{"enabled":false}}', 2],
    ['settings.json', '{"roles":["reader"]}', '{"roles":["writer"]}', 2],
    ['app.yml', 'environment: production\nttl: 5', 'environment: production\nttl: 8', 1],
    ['settings.json', '{"environment":"test"}', '{"environment":"prod"}', 1],
    ['app.yaml', 'security:\n  enabled: true', 'security:\n  enabled: false', 2],
    ['api/openapi.yaml', 'version: 1', 'version: 2', 2],
    ['settings.json', '{"size":1}', '{"size":', 1],
    ['settings.json', '{"size":1}', '{"size":2,"size":3}', 1],
    ['settings.json', '{"group.name":1}', '{"group":{"name":2}}', 1],
    ['settings.json', '{"size":1,"ttl":3}', '{"size":2,"ttl":5}', 1],
    ['settings.json', '{"one":1}', '{"two":1}', 1],
  ]) {
    const method = await reviewForChanges({ ...opts, files: [h.change(name, before, after)] });
    assert.equal(method.reviewCount, count, name);
  }
});

test('verified absence of edits is distinct from missing change information or a known commit', async (t) => {
  const h = fixture(t);
  const decide = async (patch) => (await reviewForChanges({ cwd: h.s.cwd, ...patch })).reviewCount;
  assert.equal(await decide({ files: [] }), 0);
  assert.equal(await decide({ request: { readOnly: true } }), 0);
  assert.equal(await decide({ request: { readOnly: true }, files: [{ path: 'pre-existing.js', status: 'M', added: 5, removed: 1 }] }), 0);
  assert.equal(await decide({ files: [], requiredReview: true }), 1);
  assert.equal(await decide({ files: [], request: { hasCommit: true } }), 1);
  assert.equal(await decide({ files: [], priorLines: Infinity }), 1);
  assert.equal(await decide({ files: [], request: { hasSpecification: true } }), 1);
  assert.equal(await decide({ paths: ['config.yaml'], request: { text: 'изменений нет', obvious: true, estimatedLines: 1 } }), 1);
});

test('a change relative to a dirty baseline cannot be identified solely by the final config diff', async (t) => {
  const h = fixture(t);
  const base = '{"cache":10,"admin":false}';
  h.change('config.json', base, '{"cache":10,"admin":true}');
  await h.start();
  await h.prepare({ paths: ['config.json'] });
  h.change('config.json', base, '{"cache":20,"admin":false}');
  h.tracked.set('config.json', 2);
  await assert.rejects(h.flow.beginVerify(h.s), /ревью/);
  assert.equal(h.state().reviewCount, 2);
});

test('native empty candidates cannot excuse a later ambiguous edit', async (t) => {
  const h = fixture(t);
  await h.start();
  await h.prepare({ paths: ['settings.json'], obvious: undefined, estimatedLines: undefined });
  assert.equal(await h.flow.beginReview(h.s), null);
  assert.ok((await h.flow.beginVerify(h.s)).id);
  h.change('settings.json', '{"a":1,"b":1}', '{"a":2,"b":2}');
  assert.deepEqual(await h.flow.beginReview(h.s), { pending: false });
  assert.equal(h.state().reviewCount, 1);
});

test('an explicit review cannot be waived by a small config change or a clean candidate', async (t) => {
  const h = fixture(t);
  await h.start();
  await h.prepare({ paths: ['settings.json'], reviewRequired: true });
  await assert.rejects(h.flow.beginVerify(h.s), /ревью/);
  h.change('settings.json', '{"size":1}', '{"size":2}');
  assert.deepEqual(await h.flow.beginReview(h.s), { pending: false });
  assert.equal(h.state().reviewCount, 1);
});

test('native approval reevaluates the scoped edit for a task with a key and catches a risky second edit', async (t) => {
  const h = fixture(t, null, { id: 't1', key: 'PROJ-103', title: 'Параметр кеша', description: '' });
  await h.start('PROJ-103');
  await h.prepare({ paths: ['config.json'] });
  const base = '{"cache":10,"roles":{"admin":false}}';
  h.change('config.json', base, '{"cache":20,"roles":{"admin":false}}');
  assert.equal(await h.flow.beginReview(h.s), null);
  const attempt = await h.flow.beginVerify(h.s);
  assert.ok(attempt.id);
  assert.equal(h.state().reviewRequired, false);
  assert.equal(attempt.requirements[0].verified, false);
  h.change('config.json', base, '{"cache":20,"roles":{"admin":true}}');
  h.tracked.set('config.json', 2);
  await assert.rejects(h.flow.verify(h.s, { id: attempt.id, outcome: 'passed' }), { status: 409 });
  assert.deepEqual(await h.flow.beginReview(h.s), { pending: false });
  assert.equal(h.state().reviewCount, 2);
});

test('preparation combines approved paths with the agent estimate, preserving review on a follow-up', async (t) => {
  const h = fixture(t, { writePaths: ['src/security/auth.ts'], acceptance: ['Проверить отказ'] });
  await h.start();
  for (const step of [1, 2]) {
    const result = await h.prepare({ profile: 'FAST', capabilityImplemented: true });
    assert.equal(result.method.guidance.mode, step === 1 ? 'normal' : 'follow-up');
    assert.equal(result.method.guidance.capability, 'implement-if-needed');
    assert.deepEqual(result.method.guidance.risks, ['security']);
    assert.equal(result.profile, 'STRICT');
    assert.equal(h.state().reviewCount, 2);
    assert.ok(h.state().reviewRequired);
    if (step === 1) await h.start('В примере было «только документация».');
  }
});

test('a change outside the estimate raises the review floor before the first review and invalidates fresh evidence', async (t) => {
  const h = fixture(t);
  await h.start();
  assert.equal((await h.prepare()).profile, 'FAST');
  h.write('src/security/auth.ts', 'version 1');
  assert.deepEqual(await h.flow.beginReview(h.s), { pending: false });
  assert.equal(h.state().profile, 'STRICT');
  assert.equal(h.state().reviewCount, 2);
  assert.equal(h.state().method.guidance.repeatReview, true);
  h.write('src/security/auth.ts', 'version 2');
  await assert.rejects(h.flow.acceptReview(h.s, ['task:1'], () => assert.fail('stale review')), /Снимок изменился/);
});

test('actual size and newly touched modules govern the candidate, unrelated pending work stays out', async (t) => {
  const h = fixture(t);
  h.write('src/security/old.ts', 'pre-existing edit');
  await h.start('Измени подпись');
  assert.equal((await h.prepare()).profile, 'FAST');
  h.write('web/src/lib/detail.test.ts', 'test\n'.repeat(30));
  await assert.rejects(h.flow.beginVerify(h.s), /ревью/);
  assert.equal(h.state().profile, 'STANDARD');
  assert.equal(h.state().reviewCount, 1);
  assert.ok(h.state().method.checks.some((item) => item.command?.at(-1) === 'test:web'));
  h.write('src/security/old.ts', 'new edit');
  await h.flow.beginReview(h.s);
  assert.equal(h.state().reviewCount, 2);
});

test('verification offers only the relevant project test suite without running it', async (t) => {
  const h = fixture(t);
  await h.start('Исправь тест.');
  await h.prepare({ paths: ['web/src/lib/agentsBoard.test.ts'] });
  h.write('web/src/lib/agentsBoard.test.ts', 'test body');
  assert.equal(await h.flow.beginReview(h.s), null);
  const { suggestedChecks } = await h.flow.beginVerify(h.s);
  assert.equal(suggestedChecks.execution, 'agent-permissions');
  assert.equal(suggestedChecks.project, undefined);
  assert.deepEqual(suggestedChecks.candidates.map((item) => item.command.at(-1)), ['test:web']);
});

test('a tracked edit crosses the small-change threshold even when the estimate was one line', async (t) => {
  const h = fixture(t);
  await h.start();
  await h.prepare({ paths: ['src/lib/a.ts', 'src/lib/b.ts'] });
  h.tracked.set('src/lib/a.ts', 10);
  h.tracked.set('src/lib/b.ts', 10);
  assert.equal(await h.flow.beginReview(h.s), null);
  assert.equal(h.state().profile, 'FAST');
  h.tracked.set('src/lib/b.ts', 11);
  assert.deepEqual(await h.flow.beginReview(h.s), { pending: false });
  assert.equal(h.state().profile, 'STANDARD');
  assert.equal(h.state().reviewCount, 1);
});

test('a small follow-up in an already modified file still obtains a fresh verification attempt', async (t) => {
  const h = fixture(t);
  const file = path.join(h.s.cwd, 'README.md');
  fs.writeFileSync(file, 'previous edit\n');
  h.tracked.set('README.md', 2);
  await h.start();
  await h.prepare();
  fs.appendFileSync(file, 'follow-up\n');
  h.tracked.set('README.md', 4);
  assert.equal(await h.flow.beginReview(h.s), null);
  const attempt = await h.flow.beginVerify(h.s);
  assert.ok(attempt.id);
  assert.equal(h.state().profile, 'FAST');
  fs.appendFileSync(file, 'another edit\n');
  h.tracked.set('README.md', 6);
  await assert.rejects(h.flow.verify(h.s, { id: attempt.id, outcome: 'passed' }), { status: 409 });
  assert.notEqual((await h.flow.beginVerify(h.s)).id, attempt.id);
});

test('a large previous delta cannot be hidden by a small final diff against HEAD', async (t) => {
  const h = fixture(t);
  const file = path.join(h.s.cwd, 'README.md');
  fs.writeFileSync(file, 'previous edit\n'.repeat(30));
  h.tracked.set('README.md', 30);
  await h.start();
  await h.prepare();
  fs.writeFileSync(file, 'single line\n');
  h.tracked.set('README.md', 1);
  assert.deepEqual(await h.flow.beginReview(h.s), { pending: false });
  assert.equal(h.state().profile, 'STANDARD');
  assert.equal(h.state().reviewCount, 1);
});

test('a saved revision without baseline line counts cannot prove a small follow-up', async (t) => {
  const h = fixture(t);
  const file = path.join(h.s.cwd, 'README.md');
  fs.writeFileSync(file, 'previous edit\n');
  h.tracked.set('README.md', 2);
  await h.start();
  await h.prepare();
  h.state().pendingVersions = h.state().pendingVersions.map(([name, version]) => [name, version]);
  fs.appendFileSync(file, 'follow-up\n');
  h.tracked.set('README.md', 3);
  await assert.rejects(h.flow.beginVerify(h.s), /ревью/);
  assert.equal(h.state().profile, 'STANDARD');
  assert.equal(h.state().verification, null);
});

test('a previous pass is only a hint for an identical scope, a new edit needs new evidence', async (t) => {
  const h = fixture(t);
  await h.start('Исправь подпись');
  await h.prepare();
  const first = await h.flow.beginVerify(h.s);
  const old = h.state();
  old.verification = { ...old.verification, passed: true, items: [{ id: 'task:1', evidence: { check: 'ok' } }] };
  old.phase = 'done';
  await h.start('Перепроверь для текущей версии');
  const revised = await h.prepare();
  assert.equal(revised.method.guidance.capability, 'preserve-and-verify');
  assert.equal(revised.requirements[0].verified, false);
  assert.ok(revised.requirements[0].priorEvidence);
  await assert.rejects(h.flow.verify(h.s, { id: first.id, outcome: 'passed' }), { status: 409 });
  h.write('README.md', 'new content');
  const attempt = await h.flow.beginVerify(h.s);
  assert.equal(attempt.requirements[0].priorEvidence, undefined);
  assert.equal(h.state().method.guidance.capability, 'implement-if-needed');
  h.write('README.md', 'changed during verification');
  await assert.rejects(h.flow.verify(h.s, { id: attempt.id, outcome: 'passed' }), /Снимок изменился/);
  assert.equal(h.state().verification, null);
});

test('a repeated beginVerify reuses only an unchanged candidate and rechecks risk after a new edit', async (t) => {
  const h = fixture(t);
  await h.start();
  await h.prepare();
  const first = await h.flow.beginVerify(h.s);
  assert.equal((await h.flow.beginVerify(h.s)).id, first.id);
  h.write('README.md', 'changed');
  const second = await h.flow.beginVerify(h.s);
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.candidate.fingerprint, first.candidate.fingerprint);
  await assert.rejects(h.flow.verify(h.s, { id: first.id, outcome: 'passed' }), { status: 409 });
  h.write('db/migration/V2.sql', 'migration');
  await assert.rejects(h.flow.beginVerify(h.s), /ревью/);
  assert.equal(h.state().reviewCount, 2);
  assert.equal(h.state().verification, null);
});
