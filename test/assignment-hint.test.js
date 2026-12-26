import assert from 'node:assert/strict';
import test from 'node:test';
import { assignmentHint } from '../server/assignment-hint.js';

test('Уточнение для конкретного узла QA не подсказывает соседний сервис или аналитика с общей целью', () => {
  const goal = 'проверка валютного лимита переводов';
  const candidates = [
    { id: 'first', node: 'qa-catalog', goal },
    { id: 'second', node: 'qa-reports', goal },
    { id: 'third', node: 'analyst', goal },
  ];
  const hint = assignmentHint('Уточнение для узла qa-reports: ' + goal, candidates, 4);
  assert.match(hint, /second.*worker_inspect.*plan_revision=4/);
  assert.doesNotMatch(hint, /first|third/);
  assert.equal(assignmentHint('Узел qa-missing: ' + goal, candidates, 4), '');
  assert.equal(assignmentHint('Проверь QA', candidates, 4), '');
});
