import { redactHistory } from './acp-recovery.js';

const FILLER = new Set(('продолжи продолжить продолжаем возобнови возобновить доработай доработать то что мы я ты вы ' +
  'вчера сегодня позавчера начали начал начинали делали работали это эту этуже тот того задачу задачи работу работой ' +
  'над для про по из под над или тоже тогда там сейчас нужно надо было была быть наша нашу наш нашему этот ' +
  'вчерашние изменения ' +
  'continue resume yesterday today what started worked were about this that the with work task project please').split(' '));
const CAP = 128;
const DAY = 24 * 60 * 60 * 1000;

const wordsOf = (text = '') => text.match(/[\p{L}\p{N}_-]+/gu) ?? [];
// A negation can veto a shortcut. It cannot authorize a different action.
const negations = new Set(['не', 'нет', 'без', 'not', 'no', 'never', 'without']);
export const negatedRequest = text => wordsOf(text.toLowerCase()).some(word => negations.has(word));
const requestLead = (text) => text.trim().split(/\r?\n/u, 1)[0].toLowerCase().replaceAll('ё', 'е')
  .replace(/^(?:пожалуйста|please)[,\s]+/u, '');
const resembles = (word, forms) => !!word && forms.some((form) => word === form || near(word, form));
const actionWord = (word, forms) => resembles(word, forms) &&
  !/^(?:продолж|возобнов|додела|доработа|закончи?|заверши?|поправ|исправ)(?:[ую]|и?л[аи]?|[еи]м|[еи]т|ишь)$/u.test(word);
const continueForms = ['продолжи', 'продолжай', 'продолжаем', 'продолжить', 'возобнови', 'возобновить', 'доработай', 'доработать'];
const finishForms = ['доделай', 'закончи', 'заверши'];
const repairForms = ['поправь', 'исправь', 'доработай'];
const remainderForms = ['оставшееся', 'оставшуюся', 'остальное', 'недостающее'];

export function continuationTail(text) {
  const firstLine = requestLead(text);
  const word = /^[\p{L}]+(?=$|[\s,.:!?])/u.exec(firstLine)?.[0];
  if (firstLine.endsWith('?') || !word || !(word === 'resume' || word === 'continue' || actionWord(word, continueForms))) return null;
  return firstLine.slice(word.length).replace(/^[\s,.:!-]+/u, '');
}

/** Only an exact continuation command may address the first line of a longer message. */
export function continuationAddress(text) {
  const clean = text.trim();
  const [firstLine] = clean.split(/\r\n?|\n/u, 1);
  const line = firstLine.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  const parts = /^([\p{L}]+)(?:\s+|:\s*)(\S.*)$/u.exec(line);
  const verb = parts?.[1].toLowerCase();
  if (parts && ['resume', 'continue', ...continueForms, ...finishForms, ...repairForms].includes(verb)) return parts[2];
  return firstLine === clean ? line : '';
}

export function remainingWorkRequest(text) {
  const firstLine = requestLead(text);
  if (!/^\p{L}/u.test(firstLine) || firstLine.endsWith('?')) return false;
  if (/^(?:(?:возьми|выполни|реализуй|сделай)\s+(?:(?:эту|текущую)\s+)?(?:задачу|работу)|(?:сделай|поправь)\s*,?\s+(?:что\s+(?:надо|нужно)|как\s+договорились))[.!…]*$/u.test(firstLine)) return true;
  const tail = continuationTail(firstLine);
  if (tail !== null && /^(?:(?:эту|текущую)\s+)?(?:задачу|работу|дальше)[.!…]*$/u.test(tail)) return true;
  const startsWithRepair = actionWord(wordsOf(firstLine)[0], repairForms);
  const request = (tail !== null && !startsWithRepair ? tail : firstLine).split(/[`"«]/u, 1)[0].trim();
  const clauses = request.split(/(?:[,;.!]+\s*(?:(?:и|затем|потом)\s+)?|\s+(?:и|затем|потом)\s+)/u).map((clause) => clause.trim()).filter(Boolean);
  const [verb, object] = wordsOf(clauses[0] ?? '');
  const finishes = (clause) => actionWord(wordsOf(clause)[0], finishForms);
  const refersToRemainder = (clause) => wordsOf(clause).slice(1).some((word) => resembles(word, remainderForms));
  if (finishes(clauses[0]) && (!object || ['там', 'это', 'ее', 'все'].includes(object) ||
      resembles(object, ['задачу', 'работу']) || refersToRemainder(clauses[0]))) return true;
  if (startsWithRepair || actionWord(verb, repairForms)) {
    const target = ['эту', 'текущую', 'нашу'].includes(object) ? wordsOf(clauses[0])[2] : object;
    return resembles(target, ['задачу', 'работу', 'замечания']) || refersToRemainder(clauses[0]);
  }
  if (resembles(verb, ['посмотри', 'проверь'])) {
    const words = wordsOf(request);
    const review = resembles(object, ['задачу']) || words.some((word, index) => {
      if (word !== 'что' && word !== 'где') return false;
      const after = index + (['еще', 'еше'].includes(words[index + 1]) ? 2 : 1);
      return resembles(words[after], ['осталось']) || words[after] === 'не' && resembles(words[after + 1], ['готово', 'сделано']);
    });
    return review && clauses.slice(1).some((clause, index) => {
      const [action] = wordsOf(clause);
      return finishes(clause) || actionWord(action, repairForms) && refersToRemainder(clause) ||
        /^сделай(?:\s+что\s+(?:надо|нужно)$|$)/u.test(clause) && (clause !== 'сделай' || /^что\s+(?:надо|нужно)/u.test(clauses[index + 2] ?? ''));
    });
  }
  const partial = /^(?:там\s+)?(?:уже\s+)?часть\s+(?:задачи|работы)\s+(?:уже\s+)?(?:сделали|сделана|выполнили)[,\s]+/u.exec(request);
  return !!partial && finishes(request.slice(partial[0].length));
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
