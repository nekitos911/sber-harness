import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksReleaseAuthority, targetRequest } from '../server/releases.js';

const existingPrAudit = 'Повторно проверь расчёт по задаче. Сверь проект, рабочие копии, актуальные головы и базы двух ПР. '
  + 'Сохрани готовое, исправь только подтверждённое в изолированных копиях. ПР 17, чужие копии и трекер не трогай. '
  + 'Без новых ПР, слияния и отправки до согласования. DEMO-431. example-module. '
  + 'PR 18: feature/DEMO-431 - develop. PR 19: feature/DEMO-431-rel162 - release/1.62.0. SDD.';
const existingPrCorrections = 'В example-module проверь по исходной задаче и SDD метрики в двух уже открытых PR 18 и 19. '
  + 'Если что-то упущено, исправь в этих же ветках. Требования из docs. Не создавай новых PR, не затрагивай 17 и чужие '
  + 'изменения. Перед отправкой в обе ветки покажи результат.';

test('descriptions of existing PR heads and bases leave the chat on its ordinary route', () => {
  assert.equal(targetRequest(existingPrAudit), null);
});

test('existing-PR corrections and a preview request do not name new targets', () => {
  assert.equal(targetRequest(existingPrCorrections), null);
});

test('references in a report and text addressing both branches are not target commands', () => {
  for (const text of [
    'Добавь к отчёту сведения о ветке feature/demo и release/1.62.0. Без новых PR.',
    'Подготовь отчёт. Перед отправкой в обе ветки сверь расчёт. Не создавай новых PR.',
    'Update the report with references to release/1.62.0 and feature/demo. Do not open new PRs.',
  ]) assert.equal(targetRequest(text), null);
});

test('an explicit release action ignores PR records and release suffixes inside branch names', () => {
  const request = targetRequest('Исправь в ветке topic, перенеси в rel162 и feature/demo-rel163. '
    + 'PR #18: feature/demo-rel161 -> release/1.61.0. Создай PR в rel162.');
  assert.deepEqual(request.refs.map(({ exact, version }) => exact ?? version), ['topic', '1.62', 'feature/demo-rel163']);
  assert.equal(request.transfer, true);
  assert.equal(request.publication[0].action, 'create');
  assert.equal(request.publication[0].refs[0].version, '1.62');
});

test('publication holds remain commands for an active release, without picking branches from chat', () => {
  for (const text of [existingPrAudit, existingPrCorrections, 'Пока без PR', 'Не публикуй пока']) {
    const request = targetRequest(text, { activeRelease: true });
    assert.deepEqual(request.refs, []);
    assert.deepEqual(request.publication.map(({ action }) => action), ['deny']);
    assert.equal(blocksReleaseAuthority(text), true);
  }
  assert.equal(targetRequest('Пока без PR').publication[0].action, 'deny');
});

test('explicit target selection, publication continuation and transfers retain their authority', () => {
  assert.equal(targetRequest('Теперь опубликуй').publication[0].action, 'create');
  assert.equal(targetRequest('Обнови оба').publication[0].action, 'update');
  assert.equal(targetRequest('Туда и туда', { previousText: 'Открой PR' }).publication[0].count, 2);
  const request = targetRequest('Перенеси из ветки topic в релиз 1.62', { directive: true });
  assert.deepEqual(request.refs.map(({ exact, version }) => exact ?? version), ['topic', '1.62']);
  assert.deepEqual(targetRequest(existingPrAudit, { explicit: ['develop'] }).refs.map(({ exact }) => exact), ['develop']);
});

test('release selection keeps established ordered, additive and withdrawal forms', () => {
  for (const [command, targets] of [
    ['Поправь release/1.62.0, release/1.63.0 и develop, основная — develop', ['develop', 'release/1.62.0', 'release/1.63.0']],
    ['Primary: develop, port to release/1.62.0', ['develop', 'release/1.62.0']],
    ['Ещё в release/1.62.0', ['release/1.62.0']],
    ['Исправь release/1.62.0, не переноси в develop', ['release/1.62.0']],
    ['В develop не надо, только в релиз', ['release']],
  ]) {
    assert.deepEqual(targetRequest(command).refs.map(({ exact, family }) => exact ?? family), targets, command);
  }
});
