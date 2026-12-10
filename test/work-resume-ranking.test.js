import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankResume, resumeRequirements, resumeTerms } from '../server/work-resume.js';

const now = new Date(2026, 11, 10, 12).valueOf();
const day = 86400000;
const text = 'продолжи то, что мы вчера начали с кешированием';

test('archives are filtered by actual activity and uncertain cold scans stay incomplete', (t) => {
  const archive = Array.from({ length: 25000 }, (_, i) => ({
    id: 'old-' + i, title: 'Кеширование каталога', activity: now - (31 + i) * day,
  }));
  const recent = Array.from({ length: 120 }, (_, i) => ({
    id: 'recent-' + i, title: i === 55 ? 'Проверка каталога' : 'Отчёт обработки',
    activity: now - day - i * 1000,
  }));
  const corpus = resumeTerms('Кеширование Redis, сохранить TTL.');
  const noise = resumeTerms('Отчёт обработки, правила конфигурации.');
  const start = performance.now();
  let examined = 0;
  const result = rankResume(text, [...archive, ...recent], (item) => {
    examined++;
    return item.id === 'recent-55' ? corpus : noise;
  }, now);
  const ms = performance.now() - start;
  assert.equal(examined, 120);
  assert.equal(result.complete, true);
  assert.deepEqual(result.ranked.map((row) => [row.candidate.id, row.strong]), [['recent-55', true]]);
  t.diagnostic(JSON.stringify({ records: archive.length + recent.length, examined, ms: Number(ms.toFixed(2)) }));

  const crowded = rankResume(text, [...recent, ...recent.map((item) => ({ ...item, id: 'second-' + item.id }))], () => corpus, now);
  assert.equal(crowded.complete, false);
  assert.equal(crowded.examined, 128);
});

test('requirements keep the original and the latest clarification without tool prose or secret values', () => {
  const messages = [
    { kind: 'user', text: 'Требование: уникальный_маркер. token=QA_PRIVATE_TOKEN' },
    ...Array.from({ length: 12 }, () => ({ kind: 'user', from: 'user', text: 'Сохрани формат интерфейса.' })),
    { kind: 'assistant', text: 'Надо добавить Kubernetes.' },
    { kind: 'user', from: 'worker-id', text: 'Попробуй Java.' },
    { kind: 'question', question: { answeredBy: 'user', answer: 'Уточнение: кеширование.' } },
  ];
  const terms = resumeRequirements(messages);
  assert(terms.has('уникальный_маркер'));
  assert(terms.has('кеширован'));
  assert(!terms.has('kubernetes'));
  assert(!terms.has('java'));
  assert(!terms.has('qa_private_token'));
});
