import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analystRequest, selectSddDocumentIntent as select } from '../server/sdd-document-intent.js';
import { prepareTextWorkflow } from '../server/workflow-intent.js';

test('new SDD proposals are distinct from updates and code-first exploration', () => {
  assert.deepEqual(select('Подготовь новый change/предложение OpenSpec по описанию'), { stage: 'propose' });
  assert.deepEqual(select('Подготовь предложение OpenSpec для новой идеи'), { stage: 'propose' });
  assert.deepEqual(select('По существующему коду подготовь SDD без реализации'), { stage: 'propose' });
  assert.deepEqual(select('Обнови SDD для change cache-fix: уточни сроки'), { stage: 'update', changeId: 'cache-fix' });
});

test('only an explicit next SDD artifact or continuation changes the document stage', () => {
  assert.deepEqual(select('Создай следующий артефакт для change cache-fix'), { stage: 'continue', changeId: 'cache-fix' });
  assert.deepEqual(select('Продолжи подготовку SDD для change «cache-fix».'), { stage: 'continue', changeId: 'cache-fix' });
  assert.deepEqual(select('Создай следующий SDD-артефакт по openspec\\changes\\cache-fix\\proposal.md'), { stage: 'continue', changeId: 'cache-fix' });
  assert.deepEqual(select('Continue preparing OpenSpec for change-id=cache-fix. Do not apply it.'), { stage: 'continue', changeId: 'cache-fix' });
  assert.deepEqual(select('Продолжи подготовку SDD'), { stage: 'continue' });
  for (const text of ['Продолжай', 'Продолжай работу для change cache-fix', 'Создай следующий артефакт CI', 'Подготовь новый change?', '/opsx:continue cache-fix']) {
    assert.equal(select(text), null, text);
  }
});

test('ambiguous and malformed references never become a chosen change', () => {
  for (const suffix of [
    'change cache-fix и change auth-fix',
    'openspec/changes/archive/cache-fix',
    'change ../../cache-fix',
    'change «cache fix»',
    'openspec/changes/cache-fix.other',
  ]) {
    assert.equal(select('Продолжи подготовку SDD для ' + suffix), null, suffix);
  }
});

test('analyst requests distinguish analysis, a complete SDD, review and code', () => {
  const url = 'https://tracker.example.invalid/swtr/units/all/unit/DEMO-41';
  for (const [request, expected] of [
    ['Сгенреируй SDD по задаче ' + url, { stage: 'propose', action: 'create' }],
    ['По коду сгенерируй SDD', { stage: 'propose', action: 'create' }],
    ['Создай техническую спецификацию', { stage: 'propose', action: 'create' }],
    ['Обнвои SDD для change cache-fix', { stage: 'update', action: 'update', changeId: 'cache-fix' }],
    ['Продолжи подготовку SDD', { stage: 'continue', action: 'continue' }],
    ['Исследуй задачу ' + url, { stage: 'explore', action: 'analyse' }],
    ['Изучи SDD', { stage: 'explore', action: 'analyse' }],
    ['Проведи ревью SDD', { stage: 'explore', action: 'review' }],
    ['Проврь спецификацию', { stage: 'explore', action: 'review' }],
    ['Сгенерируй SDD и реализуй задачу', { stage: 'propose', action: 'create', thenImplement: true }],
    ['Нужно создать SDD и реализовать задачу', { stage: 'propose', action: 'create', thenImplement: true }],
    ['Сначала подготовь SDD, после моего согласования реализуй его', { stage: 'propose', action: 'create', thenImplement: true, implementationApprovalRequired: true }],
    ['Сгенерируй SDD без реализации', { stage: 'propose', action: 'create' }],
    ['Сгенерируй SDD по задаче\nОписание: затем реализуй её', { stage: 'propose', action: 'create' }],
    ['Посмотри SDD\nopenspec/changes/cache-fix/design.md', { stage: 'explore', action: 'analyse', changeId: 'cache-fix' }],
  ]) assert.deepEqual(analystRequest(request), expected, request);
  for (const request of ['Реализуй по SDD', 'Проверь код по SDD', 'Обнови кеш согласно SDD', 'Что значит SDD?', '/opsx:apply', 'Не обновляй SDD']) {
    assert.equal(analystRequest(request), null, request);
  }
});

test('conditional implementation waits for the user even when the condition follows the action', () => {
  for (const text of [
    'Подготовь SDD в docs/cache.md и реализуй только после моего разрешения.',
    'Подготовь SDD в docs/cache.md и реализуй после того, как я подтвержу.',
    'Подготовь SDD в docs/cache.md, после моего разрешения реализуй его.',
    'Подготовь SDD,после разрешения реализуй код.',
    'Обнови SDD и реализуй только с моего согласия.',
    'Обнови SDD и реализуй по моему разрешению.',
    'Draft SDD and implement it only after my explicit permission.',
    'Update OpenSpec and implement it once I approve.',
    'Draft SDD and implement it only with my confirmation.',
    'Draft SDD and implement it only if approved.',
    'Revise OpenSpec, after my approval, implement it.',
  ]) {
    const request = analystRequest(text);
    assert.equal(request?.thenImplement, true, text);
    assert.equal(request.implementationApprovalRequired, true, text);
  }
});

test('examples and quoted commands cannot authorize implementation', () => {
  for (const text of [
    'Подготовь SDD в docs/cache.md. Включи текст “сначала проверь, затем реализуй код”.',
    'Подготовь SDD. Цитата „проверь и реализуй код“.',
    'Draft SDD. Include ‘review and implement it’.',
    "Draft SDD. Include 'review and implement it'.",
    'Draft SDD. Example: review and implement it.',
  ]) {
    const request = analystRequest(text);
    assert.equal(request?.action, 'create', text);
    assert.equal(request.thenImplement, undefined, text);
  }
});

test('implementation and lifecycle requests do not get routed as documentation', () => {
  for (const text of [
    'Реализуй SDD для change cache-fix',
    'Подготовь новый change, затем реализуй его',
    'Создай следующий артефакт для change cache-fix и /openspec-apply-change cache-fix',
    'Обнови SDD и синхронизируй спеки',
    'Подготовь новый change, затем /opsx:ff',
    'Prepare a new change and then run /opsx-onboard',
    'Update OpenSpec, then archive the change',
  ]) {
    assert.equal(select(text), null, text);
  }
  assert.deepEqual(select('Подготовь новый change, но не реализуй его'), { stage: 'propose' });
});

test('a source link cannot silently change the output from OpenSpec to Markdown', () => {
  const cwd = process.cwd();
  const config = { defaultAgent: 'fixture', agents: { fixture: { launcher: 'mock' } } };
  const route = text => prepareTextWorkflow({ config, opts: {}, text, cwd, workspaces: [] }).workflow;
  assert.equal(route('Подготовь SDD в docs/cache.md и реализуй только после моего разрешения.').implementationApprovalRequired, true);
  const create = route('Сгенерируй SDD по docs/analysis.md');
  assert.equal(create.documentFormat, 'openspec');
  assert.equal(create.reference, undefined);
  assert.equal(route('Сгенерируй SDD. Если без OpenSpec это невозможно, сообщи.').documentFormat, 'openspec');
  assert.equal(route('Сгенерируй SDD и запусти openspec validate').openSpecValidationRequired, true);
  assert.equal(route('Сгенерируй SDD. Не запускай openspec validate.').openSpecValidationRequired, undefined);
  const update = route('Обнови SDD по docs/analysis.md');
  assert.equal(update.documentFormat, 'openspec');
  assert.equal(update.reference, undefined);
  const plain = route('Подготовь обычный Markdown по docs/analysis.md и сохрани в «docs/Дизайн кэша.md»');
  assert.equal(plain.documentFormat, 'markdown');
  assert.equal(plain.reference, 'docs/Дизайн кэша.md');
  assert.equal(route('Проведи ревью SDD docs/design.md').documentFormat, 'markdown');
});
