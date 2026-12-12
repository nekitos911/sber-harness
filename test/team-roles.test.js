import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { test } from 'node:test';
import { validatePlan } from '../server/orchestration-plan.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('специализация не меняет права, независимое ревью и аудит идут на чтение', () => {
  const step = { id: 'check', goal: 'Проверить контракт', workspaceId: 'ws', access: 'write', acceptance: ['Тесты'] };
  for (const teamRole of ['auditor', 'reviewer', 'coordinator', '__proto__', 'unknown']) {
    assert.throws(() => validatePlan([{ ...step, teamRole }], () => true), { status: 400 });
  }
  assert.equal(validatePlan([{ ...step, teamRole: 'tester' }], () => true)[0].access, 'write');
  assert.equal(validatePlan([{ ...step, teamRole: 'backend', access: 'read' }], () => true)[0].access, 'read');
});

test('команда передаёт результат аналитика двум разработчикам и далее тестировщику', async t => {
  const root = tmpDir();
  const h = await startTestServer({ orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const project = async name => (await h.api('POST', '/api/workspaces', { path: makeRepo(path.join(root, name)) })).body;
  const a = await project('service-a'), b = await project('service-b');
  const check = 'node -e "require(\'node:fs\').accessSync(\'README.md\')"';
  assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [a.id]: check, [b.id]: check } } })).status, 200);
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: a.path })).body;
  const tool = async (name, args, caller = owner) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': caller.id });
  const step = (id, teamRole, project, dependencies = []) => ({ id, teamRole, workspaceId: project.id, dependencies,
    goal: 'Проверить ' + id + ' #done Готов шаг ' + id, access: teamRole === 'backend' ? 'write' : 'read', acceptance: ['Сверен ' + id] });
  const nodes = [step('spec', 'analyst', a), step('api', 'backend', a, ['spec']),
    step('storage', 'backend', b, ['spec']), step('qa', 'tester', a, ['api', 'storage'])];
  const start = await tool('submit_plan', { nodes });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.deepEqual(start.body.nodes.map(n => n.teamRole), nodes.map(n => n.teamRole));
  const final = await waitFor(async () => {
    const plan = (await tool('plan_status', {})).body;
    if (plan.nodes.some(n => ['failed', 'blocked'].includes(n.state))) assert.fail(JSON.stringify(plan.nodes.map(n => [n.id, n.reason])));
    return plan.nodes.every(n => n.state === 'accepted') && plan;
  }, { timeout: 35000, what: 'all roles accepted' });
  assert.equal(new Set(final.nodes.map(n => n.sessionId)).size, 4);
  for (const node of final.nodes) {
    const messages = (await h.api('GET', '/api/sessions/' + node.sessionId + '/messages')).body;
    const spec = messages.find(m => m.kind === 'user').text;
    assert.ok(spec.includes('Роль в команде — ' + node.teamRoleLabel), node.id);
    for (const other of node.dependencies) assert.ok(spec.includes('Готов шаг ' + other), other);
  }
});

test('агент запрашивает правила и статус публикации только для своей рабочей папки', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const cwd = makeRepo(path.join(h.dataDir, 'repo'));
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd, agent: 'mock' })).body;
  const inspect = args => h.api('POST', '/api/agent/inspect_context', args, { 'x-harness-session': s.id });
  fs.mkdirSync(path.join(cwd, 'web'));
  fs.writeFileSync(path.join(cwd, 'web', 'fees.test.ts'), 'export {}');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: {
    test: 'node --test "test/*.test.js"', 'test:web': 'node --test "web/*.test.ts"', typecheck: 'tsc --noEmit',
  } }));
  const checks = await inspect({ include_checks: true, check_paths: ['web/fees.test.ts'] });
  assert.equal(checks.status, 200);
  assert.deepEqual(checks.body.checks.candidates.map(c => c.argv?.at(-1)), ['typecheck', 'test:web']);
  assert.equal(checks.body.checks.required, false);
  assert.equal((await inspect({ include_checks: true, check_paths: ['../other/secret'] })).status, 400);
  const module = path.join(cwd, 'fees');
  fs.mkdirSync(path.join(module, 'src/test/java'), { recursive: true });
  fs.writeFileSync(path.join(module, 'build.gradle'), 'plugins { id "java" }');
  const paths = Array.from({ length: 30 }, (_, i) => 'fees/src/test/java/' + 'LongClass'.repeat(9) + i + 'Test.java');
  for (const file of paths) fs.writeFileSync(path.join(cwd, file), '');
  const gradle = async files => (await inspect({ include_checks: true, check_paths: files })).body.checks;
  const selected = (await gradle(paths.slice(0, 10))).candidates.find(c => c.name === 'java-targeted');
  assert.equal(selected.argv.filter(arg => arg === '--tests').length, 10);
  assert.match(selected.argv.at(-1), /9Test$/);
  const large = await gradle(paths);
  assert.equal(large.partial, true);
  assert.equal(large.candidates.find(c => c.name === 'java-targeted').argv, undefined);
  const result = await inspect({ include_git: true });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.git.workspaceId, ws.id);
  assert.equal(result.body.git.publication.state, 'unconfigured');
  assert.equal(result.body.git.publication.branch, 'develop');
  assert.ok(result.body.git.commitAdvice);
  assert.equal((await inspect({})).body.git, undefined);
  assert.equal((await inspect({ include_git: true, workspace_id: 'other' })).status, 400);
  assert.equal((await h.api('PUT', '/api/settings', { orchestration: { smartFeatures: { advice: false } } })).status, 200);
  const off = (await inspect({ include_git: true, include_checks: true })).body;
  assert.equal(off.git.commitAdvice, undefined);
  assert.equal(off.checks.candidates, undefined);
  assert.equal(off.git.publication.state, 'unconfigured');
});
