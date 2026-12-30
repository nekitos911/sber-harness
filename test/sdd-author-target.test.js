import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { prepareTextWorkflow, simpleWorkQuestion } from '../server/workflow-intent.js';
import { createSddCycle } from '../server/sdd-cycle.js';
import { createSddProcedures } from '../server/sdd-procedures.js';
import { initializeOpenSpecFixtureProject, installOpenSpecFixture } from './fixtures/synthetic-openspec.js';
import { rmrf, tmpDir } from './helpers.js';

const config = { defaultAgent: 'mock', agents: { mock: { launcher: 'mock' } } };

function fixture(t) {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const workspaces = ['alpha', 'beta'].map(name => ({ name, id: name + '-id', path: path.join(cwd, name) }));
  for (const ws of workspaces) initializeOpenSpecFixtureProject(ws.path);
  const [alpha, beta] = workspaces;
  const folder = 'openspec/changes/list-items';
  fs.mkdirSync(path.join(alpha.path, folder));
  const route = (text, project) => prepareTextWorkflow({ config, opts: {}, text,
    cwd: project?.path ?? cwd, root: !project, workspaces })?.workflow;
  const scope = async (text, answer) => {
    const s = { id: 'owner', cwd, workflow: route(text) };
    const store = { db: { workspaces }, commitDb() {} };
    const sessions = { find: () => s, update() {}, messages: () => answer ? [{ question: { answeredBy: 'user', answer } }] : [] };
    const cycle = createSddCycle({ store, sessions, config });
    await cycle.begin(s, [{ from: 'user', text }]);
    return cycle.scope(s, {});
  };
  return { alpha, beta, folder, route, scope, cwd };
}

test('a document target stays distinct from the projects being described', async t => {
  const { alpha, cwd, folder, scope } = fixture(t);
  const previous = process.env.PATH;
  process.env.PATH = installOpenSpecFixture(path.join(cwd, 'cli')).bin + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  for (const address of ['change list-items', 'alpha/' + folder + '/proposal.md']) {
    const plan = await scope('Обнови существующий SDD по реализации alpha и beta для ' + address);
    assert.equal(plan.root, alpha.path);
    assert.equal(plan.changeId, 'list-items');
  }
  const markdown = await scope('По коду составь спецификацию в alpha/docs/report.md для alpha и beta');
  assert.equal(markdown.root, alpha.path);
  assert.equal(markdown.artifacts[0].pattern, 'docs/report.md');
  await assert.rejects(scope('По коду составь спецификацию для alpha и beta'), { status: 409 });
  assert.equal((await scope('Подготовь обычный Markdown для alpha и beta', alpha.id)).root, alpha.path);
});

test('an explicit project path never falls back to another project with the same change', t => {
  const { alpha, beta, folder, route } = fixture(t);
  assert.throws(() => route('Обнови SDD beta/' + folder), { status: 409 });
  assert.throws(() => route('Обнови SDD beta/' + folder, alpha), { status: 409 });
  assert.throws(() => route('Обнови SDD beta/docs/design.md', alpha), { status: 409 });
  fs.mkdirSync(path.join(beta.path, folder));
  assert.throws(() => route('Обнови SDD для change list-items'), { status: 409 });
  assert.equal(route('Обнови SDD «beta/' + folder + '»').changeDirectory, beta.path);
  assert.equal(route('По коду составь спецификацию в alpha/openspec/changes/new-list для alpha и beta').changeDirectory, alpha.path);
});

test('a project update retains the existing document or named change without authorizing implementation', t => {
  const { alpha, route } = fixture(t);
  const flow = route('Обнови существующий SDD list-items по реализации. Уточни ограничения.', alpha);
  assert.equal(flow.change, 'list-items');
  assert.equal(flow.changeDirectory, alpha.path);
  assert.equal(flow.thenImplement, undefined);
  const plain = route('Обнови существующую спецификацию по реализации в docs/design.md', alpha);
  assert.equal(plain.documentAction, 'update');
  assert.equal(plain.reference, 'docs/design.md');
  assert.equal(plain.thenImplement, undefined);
});

test('indirect questions stay in chat and a second instruction still requires work admission', t => {
  assert.equal(simpleWorkQuestion('Подскажи, почему возникает ошибка'), true);
  assert.equal(simpleWorkQuestion('Подскажите, где в спецификации описаны ограничения?'), true);
  assert.equal(simpleWorkQuestion('Подскажи, почему возникает ошибка и исправь обработчик'), false);
  const { alpha } = fixture(t);
  const s = { id: 'chat', agent: 'mock', cwd: alpha.path, turnCount: 1 };
  const messages = () => [{ kind: 'user', from: 'user', turn: 1, queueId: 'q', requestText: 'Почему в SDD нет схемы?' }];
  const procedures = createSddProcedures({ config, sessions: { messages, isRunning: () => true }, assertWorkUnblocked() {} });
  for (const stage of ['apply', 'update']) {
    assert.throws(() => procedures.select(s, { stage, kind: 'command', name: 'opsx-' + stage, change: 'list-items' }), { status: 403 });
  }
});

test('a leading tracker URL preserves explicit authoring without interpreting an ordinary task as an SDD', t => {
  const { cwd } = fixture(t);
  const urlTemplate = 'https://tracker.example.invalid/issue/{key}';
  const link = urlTemplate.replace('{key}', 'TEST-31');
  const prepare = (text, notes) => prepareTextWorkflow({ config: { ...config, integrations: { tasks: { urlTemplate } } },
    opts: { input: text, notes }, text, cwd, workspaces: [] })?.workflow;
  for (const flow of [prepare('Сделай SDD по задаче ' + link), prepare(link + ' — составь спецификацию'),
    prepare(link + '\nСделай SDD, не меняй код'), prepare(link, 'Подготовь SDD')]) {
    assert.equal(flow?.intent, 'draft-sdd');
    assert.equal(flow.documentAction, 'create');
    assert.equal(flow.thenImplement, undefined);
  }
  for (const input of [link, link + ' Реализуй задачу', link + '\nКак составить SDD?',
    link + '\n> Сделай SDD', 'https://other.invalid/example Сделай SDD']) assert.equal(prepare(input), undefined, input);
});
