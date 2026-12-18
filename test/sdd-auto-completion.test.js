import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { prepareTextWorkflow } from '../server/workflow-intent.js';

const prompt = 'По ITEM-12 проверь данные в открытых PR 8 и 9 по исходной задаче и SDD list-by-state из specs-repo на abc1234. Доработай их при необходимости. Оставь изменения локально для просмотра. Работу по PR 7 и чужие изменения сохрани.';
const local = 'Проверь код по SDD openspec/changes/list-by-state/tasks.md. Доработай его при необходимости.';
const markdown = 'Проверь код по SDD docs/rules.md. Доработай его при необходимости.';
const artifact = 'openspec/changes/list-by-state/tasks.md';
const select = (text, cwd = process.cwd()) => prepareTextWorkflow({
  config: { defaultAgent: 'fixture', agents: { fixture: { launcher: 'gigacode' } } },
  opts: {}, text, cwd, workspaces: [],
})?.workflow;

test('a neutral lead with conditional implementation explicitly grounded in SDD is managed work', () => {
  for (const text of [prompt, local, markdown]) assert.equal(select(text)?.intent, 'implement-sdd', text);
  for (const text of [
    'Проверь код по SDD list-by-state.',
    'Проверь код по SDD list-by-state. Не дорабатывай его.',
    'Проверь код по SDD list-by-state. Доработай его при необходимости?',
    'Проверь код по SDD list-by-state. «Доработай его при необходимости».',
    'Проверь код по SDD list-by-state.\n> Доработай его при необходимости.',
    'Проверь код по SDD list-by-state.\n\x60\x60\x60\nДоработай его.\n\x60\x60\x60',
    '/command Проверь код по SDD list-by-state. Доработай его.',
    'Проверь код. Доработай его. Упомяни SDD в отчёте.',
    'Проверь Markdown по SDD list-by-state. Доработай документ.',
    'Проверь код по SDD list-by-state. Доработай отчёт.',
  ]) assert.notEqual(select(text)?.intent, 'implement-sdd', text);
});

async function fixture(t, request, sources, { method, lead } = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sdd-auto-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  for (const file of sources) {
    await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await fs.writeFile(path.join(cwd, file), '- [ ] Preserve result ordering\n');
  }
  if (method) {
    const methodDir = path.join(cwd, '.gigacode', 'commands');
    await fs.mkdir(methodDir, { recursive: true });
    await fs.writeFile(path.join(methodDir, method.name + '.md'), method.command + '\n');
  }
  const session = { id: 'writer', workspaceId: 'repo', cwd, workflow: select(request), agent: 'fixture',
    ...(lead ? { role: 'coordinator', approvalMode: 'plan' } : {}) };
  const messages = [{ kind: 'user', from: 'user', text: request, queueId: 'q1' }];
  const store = { db: {}, commitDb() {} };
  const flow = createNativeWorkflow({
    store, sessions: { messages: () => messages, update: (_, patch) => Object.assign(session, patch) },
    config: { agents: { fixture: { userHooks: false, userSettingsPath: path.join(cwd, 'absent') } } },
    workspaces: () => [{ id: 'repo', isGit: false, path: cwd }],
    taskFor: () => null, checkFor: () => null,
  });
  await flow.beginTurn(session, [{ id: 'q1', from: 'user', text: request }]);
  const prepare = (args = {}) => flow.prepare(session, {
    criteria: ['Preserve result ordering'], sources: sources.map(file => ({ kind: 'sdd', path: file })),
    ...(lead ? { workspaceIds: ['repo'] } : {}), ...args,
  });
  const review = async () => {
    const round = await flow.beginReview(session);
    if (!round) return;
    const ids = flow.detail(session).requirements.map(({ id }) => id);
    for (let index = 0; index < flow.state(session).reviewCount; index++) {
      if (index) await flow.beginReview(session);
      await flow.acceptReview(session, ids, () => ({
        id: 'reviewer-' + index, observed: true, family: 'family-' + index, providerSession: 'provider-' + index,
      }));
    }
  };
  return { flow, session, prepare, cwd, messages, review };
}

test('the external revision needs an exact change without choosing a local namesake', async t => {
  const f = await fixture(t, prompt, [artifact]);
  const result = await f.prepare({ change: 'list-by-state' });
  assert.equal(result.needsChange, true);
  assert.deepEqual(result.changeCandidates, []);
  await assert.rejects(f.flow.beginVerify(f.session), { status: 409 });
});

test('a local OpenSpec change without verify cannot degrade to a checklist', async t => {
  const f = await fixture(t, local, [artifact]);
  await f.prepare();
  await f.review();
  await assert.rejects(f.flow.beginVerify(f.session), { status: 409, message: /verify/ });
});

test('quoted and fenced examples do not add mandatory SDD sources during preparation', async t => {
  const request = [markdown, '  > SDD docs/example.md', '~~~md', 'SDD docs/missing.md', '~~~',
    '````text', '```', 'openspec/changes/other/tasks.md', '````', '```', 'SDD docs/unfinished.md'].join('\r\n');
  const f = await fixture(t, request, ['docs/rules.md']);
  assert.deepEqual(f.session.workflow.requiredSources, ['docs/rules.md']);
  await f.prepare();
  assert.equal(f.session.nativeWorkflow.phase, 'implementing');
});

test('explicit SDD paths and links survive quoted examples and matching fences', () => {
  const text = ['Реализуй по SDD «docs/План работ.md», `docs/other.md`', '> openspec/changes/example',
    '```md', 'SDD docs/example.md', '~~~~', 'SDD docs/still-example.md', '```',
    'SDD: [rules](<docs/rules file.md>)', 'SDD "docs\\windows.md"', 'openspec/changes/real'].join('\n');
  const workflow = select(text);
  assert.deepEqual(workflow.requiredSources, ['docs/План работ.md', 'docs/other.md', 'docs/rules file.md', 'docs/windows.md']);
  assert.deepEqual(workflow.requiredChangePaths, ['openspec/changes/real']);
});

test('plain Markdown still takes the criterion-evidence route', async t => {
  const f = await fixture(t, markdown, ['docs/rules.md']);
  await f.prepare();
  await f.review();
  const attempt = await f.flow.beginVerify(f.session);
  assert.equal(attempt.method, 'checklist');
  await assert.rejects(f.flow.verify(f.session, { id: attempt.id, outcome: 'passed',
    items: attempt.requirements.map(({ id }) => ({ id })) }), { status: 409, message: /наблюдением/ });
});

test('a named change without an exact artifact requires disambiguation', async t => {
  const f = await fixture(t, 'Проверь код по SDD list-by-state. Доработай его при необходимости.', []);
  const result = await f.prepare();
  assert.equal(result.needsChange, true);
  assert.deepEqual(result.changeCandidates, []);
});

test('two accepted targets cannot be covered by one OpenSpec verification', async t => {
  const f = await fixture(t, local, [artifact], { lead: true });
  await f.prepare();
  // Model the output of the coordinator's accepted-tree collection.
  f.flow.acceptedTrees = async () => [
    { cwd: f.cwd, fingerprint: 'first', workspaceId: 'repo' },
    { cwd: path.join(f.cwd, 'other-tree'), fingerprint: 'second', workspaceId: 'other' },
  ];
  await assert.rejects(f.flow.beginVerify(f.session), { status: 409, message: /отдельные проверяющие попытки/ });
});

for (const variant of ['implementation', 'validate-only', 'clean-exit', 'changed-tree']) {
  test('automatic completion observes the assigned procedure and current tree: ' + variant, async t => {
    const procedure = 'opsx-verify';
    const command = variant === 'validate-only' ? 'openspec validate list-by-state --strict' : 'node check.mjs list-by-state';
    const f = await fixture(t, local, [artifact], { method: { name: procedure, command } });
    const { flow, session, cwd, messages } = f;
    await f.prepare();
    await f.review();
    const attempt = await flow.beginVerify(session);
    assert.equal(attempt.method, 'installed');
    await assert.rejects(flow.readyToFinish(session), { status: 409 });
    const verifier = { id: 'verifier', cwd, turnCount: 1, mcpLease: { id: 'lease' } };
    flow.bindVerifier(session, attempt.id, verifier.id);
    const report = { id: attempt.id, outcome: 'passed', findings: [], items: [] };
    await assert.rejects(flow.verify(session, report), { status: 403 });
    flow.verifierMethod(session, { id: attempt.id, name: procedure, phase: 'completion' }, verifier);
    const tool = 'run_shell_command';
    const input = { command: variant === 'validate-only' ? 'node check.mjs list-by-state' : command };
    for (const { id } of attempt.requirements) {
      flow.expect(session, { id: attempt.id, requirementId: id, tool, input,
        expect: { path: ['output'], op: 'contains', value: 'ordering confirmed' } }, verifier);
      report.items.push({ id, evidence: ['implementation'] });
    }
    const observe = (id, command, output) => messages.push({
      id, kind: 'tool', sessionId: verifier.id, turn: verifier.turnCount, at: Date.now(),
      tool: { name: tool, status: 'ok', evidenceLease: verifier.mcpLease.id, input: { command },
        output: JSON.stringify({ type: 'shell_result', version: 1, directory: cwd,
          exitCode: 0, outcome: 'completed', truncated: false, output }) },
    });
    if (variant === 'validate-only') observe('validate', command, 'spec valid');
    observe('implementation', input.command, variant === 'clean-exit' ? '' : 'ordering confirmed');
    if (variant === 'clean-exit') {
      assert.equal((await flow.verify(session, report, verifier)).outcome, 'failed');
      return;
    }
    if (variant === 'validate-only') {
      assert.equal((await flow.verify(session, report, verifier)).outcome, 'unknown');
      assert.match(flow.state(session).reason, /verify не дала наблюдения реализации/);
      await assert.rejects(flow.readyToFinish(session), { status: 409 });
      return;
    }
    assert.equal((await flow.verify(session, report, verifier)).trust, 'observed-verify');
    if (variant === 'changed-tree') {
      await fs.writeFile(path.join(cwd, 'changed.txt'), 'new implementation');
      await assert.rejects(flow.readyToFinish(session), { status: 409, message: /Снимок изменился/ });
    } else {
      assert.equal((await flow.readyToFinish(session)).verification.implementationVerifier, verifier.id);
    }
  });
}
