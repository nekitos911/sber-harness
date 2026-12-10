import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectSddDocumentIntent as select } from '../server/sdd-document-intent.js';

test('new SDD proposals are distinct from updates and code-first exploration', () => {
  assert.deepEqual(select('Подготовь новый change/предложение OpenSpec по описанию'), { stage: 'propose' });
  assert.deepEqual(select('Подготовь предложение OpenSpec для новой идеи'), { stage: 'propose' });
  assert.deepEqual(select('По существующему коду подготовь SDD без реализации'), { stage: 'explore' });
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
