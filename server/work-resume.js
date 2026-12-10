import { redactHistory } from './acp-recovery.js';

const FILLER = new Set(('продолжи продолжить продолжаем возобнови возобновить доработай доработать то что мы я ты вы ' +
  'вчера сегодня позавчера начали начал начинали делали работали это эту этуже тот того задачу задачи работу работой ' +
  'над для про по из под над или тоже тогда там сейчас нужно надо было была быть наша нашу наш нашему этот ' +
  'вчерашние изменения ' +
  'continue resume yesterday today what started worked were about this that the with work task project please').split(' '));
const CAP = 128;
const DAY = 24 * 60 * 60 * 1000;

export function remainingWorkRequest(text) {
  const firstLine = text.trim().split(/\r?\n/u, 1)[0].replace(/^пожалуйста[,\s]+/iu, '');
  if (/^посмотри\s+задачу(?=$|\s|[,.:!?])/iu.test(firstLine)) {
    return /(?:\sи\s+|,\s*)(?:(?:поправь|исправь|доделай)\s+оставшееся|сделай\s*,?\s+что\s+(?:надо|нужно))(?=$|\s|[,.!?])/iu.test(firstLine);
  }
  return /^(?:(?:там\s+)?(?:уже\s+)?часть\s+(?:задачи|работы)\s+(?:уже\s+)?(?:сделали|сделана|выполнили)[,\s]+(?:доделай|закончи)|исправь\s+замечания\s+после\s+ревью)(?=$|\s|[,.:!?])/iu.test(firstLine);
}

export function resumeTerms(text, limit = 80) {
  const clean = redactHistory(String(text ?? '').slice(0, 10000)).normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
  const result = new Set();
  for (const raw of clean.match(/[\p{L}\p{N}_-]+/gu) ?? []) {
    if (raw.length < 3 || raw.length > 50 || FILLER.has(raw) || /^\d+$/.test(raw)) continue;
    const cache = /^(?:cache[ds]?|caching|к[еэ]ш(?:ирова[\p{L}]*|а|у|е|ем|и|ей|ами)?)$/u.test(raw);
    const word = cache ? 'кеширован'
      : raw.length > 5 && /^[а-я]+$/u.test(raw) ? raw.replace(/(?:иями|ами|ием|ением|ыми|ими|ого|ему|ому|ая|яя|ое|ее|ие|ии|ия|ий|ый|ой|ам|ях|ов|ей|ом|ем|ах|а|у|ы|и)$/u, '')
        : raw;
    if (word.length >= 3) result.add(word);
    if (result.size >= limit) break;
  }
  return result;
}

export const hasResumeTopics = (text) => resumeTerms(text, 16).size > 0;

export function resumeRequirements(messages) {
  const entries = [];
  let first = null;
  for (const message of messages) {
    const human = message.kind === 'user' && (!message.from || message.from === 'user') && !message.imported && !message.answerTo;
    const answer = message.kind === 'question' && message.question?.answeredBy === 'user' && !message.question.originSessionId;
    const text = human ? message.text : answer ? message.question.answer : null;
    if (typeof text !== 'string' || !text.trim() || /^\s*\//.test(text)) continue;
    const original = text.startsWith('[harness] Продолжение ') ? text.split('\n\n').slice(1).join('\n\n') : text;
    first ??= original.slice(0, 1700);
    entries.push(original.slice(0, 1700));
    if (entries.length > 5) entries.shift();
  }
  return resumeTerms([first, ...entries].filter(Boolean).join('\n'), 220);
}

function near(a, b) {
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    return a.slice(i + 1) === b.slice(i + 1) ||
      (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

function days(text, now) {
  const named = /(?:^|[^\p{L}])(вчера(?:шни[ехйя])?|сегодня|позавчера|yesterday|today)(?!\p{L})/iu.exec(text)?.[1]?.toLowerCase();
  if (!named) return { after: now - 30 * DAY, before: now + 1 };
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - (named === 'позавчера' ? 2 : named.startsWith('вчера') || named === 'yesterday' ? 1 : 0));
  const after = date.valueOf();
  date.setDate(date.getDate() + 1);
  return { after, before: date.valueOf() };
}

export function rankResume(text, candidates, requirements, now = Date.now()) {
  const query = [...resumeTerms(text, 16)];
  if (!query.length) return { ranked: [], complete: true, examined: 0 };
  const { after, before } = days(text, now);
  const recent = candidates.filter((candidate) => candidate.activity >= after && candidate.activity < before);
  const ranked = recent.map((candidate) => {
    const title = resumeTerms(candidate.searchTitle ?? candidate.title);
    return { candidate, title, titleExact: query.filter((term) => title.has(term)).length };
  }).sort((a, b) => b.titleExact - a.titleExact || b.candidate.activity - a.candidate.activity)
    .slice(0, CAP).map(({ candidate, title, titleExact }) => {
      const corpus = requirements(candidate);
      const exact = query.filter((term) => corpus.has(term)).length;
      const words = [...corpus, ...title];
      const fuzzy = query.filter((term) => !corpus.has(term) && words.some((word) => near(term, word))).length;
      return { candidate, exact, fuzzy, titleExact, strong: exact >= Math.max(1, Math.ceil(query.length / 2)) };
    }).filter((row) => row.exact || row.fuzzy || row.titleExact)
    .sort((a, b) => b.exact - a.exact || b.fuzzy - a.fuzzy || b.titleExact - a.titleExact || b.candidate.activity - a.candidate.activity);
  return { ranked, querySize: query.length, complete: recent.length <= CAP, examined: Math.min(CAP, recent.length) };
}
