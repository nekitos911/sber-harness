import { resumeTerms } from './work-resume.js';

// A candidate is a pointer for inspection. Never forward a user message based on word overlap.
export function assignmentHint(text, candidates, revision) {
  const addressed = revision != null && /^\s*(?:узел|(?:уточнение\s+)?для\s+узла|node)\s+([a-z0-9_-]{1,48})\s*:/iu.exec(text)?.[1];
  const terms = resumeTerms(text);
  const hits = [];
  for (const { id, key, task, goal, node } of candidates) {
    if (addressed) {
      if (node === addressed) hits.push({ id, node, score: 100 });
      continue;
    }
    const exact = [id, key, task].some(value => value && terms.has(String(value).toLowerCase()));
    const words = resumeTerms(goal, 40);
    let common = 0;
    for (const word of words) if (terms.has(word)) common++;
    if (!exact && (common < 3 || common * 2 < Math.min(words.size, terms.size))) continue;
    hits.push({ id, node, score: exact ? 100 + common : common });
  }
  if (!hits.length) return '';
  const best = hits.sort((a, b) => b.score - a.score).slice(0, 3).map(({ id, node }) => ({ id, node }));
  return '[harness] Возможные исполнители для уточнения ' + JSON.stringify(best) +
    '. Сверь задачу и область через worker_inspect. При совпадении передай только уточнение через send_message с subtype="requirements_clarification"' +
    (revision != null ? ' и plan_revision=' + revision + '. Меняй критерии через revise_plan' : '') +
    '. Проверь квитанцию. Не дублируй назначение и не рассылай текст всем.';
}
