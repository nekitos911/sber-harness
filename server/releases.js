import * as git from './git.js';
import { nearWord } from './task-intent.js';

const REF_RE = /(?<![\p{L}\d])(?:релиз[а-яё]*|release|rel)[\s/-]*v?(\d+(?:\.\d+){0,2})/giu; // also «release/1.54.0»
const BRANCH_RE = /^release[/-]v?(\d+(?:\.\d+){0,2})(?:[-._][\w.-]+)?$/;
const BRANCH_NAME = /(?<![\p{L}\p{N}_.:/-])(?:(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)[\p{L}\p{N}_.\/-]+|(?:release|hotfix|maintenance|support|feature|bugfix)[/-][\p{L}\p{N}_.\/-]+|develop|main|master|trunk)(?![\p{L}\p{N}_:/(-])/giu;
const NAMED_BRANCH = /(?<![\p{L}\p{N}_])(?:(?:(?:в|на)\s+ветк[уе]|(?:из|от)\s+ветки|(?:into|to|in|on|from)\s+(?:the\s+)?branch|(?:основная|первичная)\s+ветка|primary\s+branch)\s+|(?:ветк[а-яё]*|branch)\s*[:=]\s*)[`"«]?([\p{L}\p{N}_.\/-]+)|[`"«]([\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*)[`"»]/giu;
const ACTION = /^(?:(?:пожалуйста|please|теперь|then|да)[\s,]+)*(?:исправ\S*|поправ\S*|почин\S*|обнов\S*|добав\S*|реализ\S*|сдела\S*|выполн\S*|внес\S*|возьми|доработ\S*|продолж\S*|перенес\S*|перено\S*|подгот\S*|откро\S*|созда\S*|нужно|требуется|сначала|основная\s+ветка|fix|implement|add|update|patch|port|backport|forward-port|open|create|make|apply|continue|resume|ship|hotfix|primary)(?=$|[\s,.:!?])/iu;
const TRANSFER = /(?:^|[^\p{L}\d])(?:перенес[а-яё]*|перенос[а-яё]*|портиру[а-яё]*|(?:back|forward-)?port|cherry-pick|carry)(?=$|[^\p{L}\d])/iu;
const PR_OBJECT = /(?<![\p{L}\p{N}_/-])(?:[pп][rр](?:s|а|ы|ов)?|пулл?[ -]реквест[а-яё]*|pull[ -]requests?)(?![\p{L}\p{N}_/-])/giu;
const PR_RECORD = new RegExp(String.raw`(?:^|[\n\r;,]|[.!?](?=\s))\s*(?:[-*]\s+)?${PR_OBJECT.source}\s*(?:#|№)?\s*\d+\s*[:—–-][^;\r\n!?]*?(?=[.!?](?:\s|$)|[;\r\n!?]|$)`, 'giu');
const PR_CREATE = ['открой', 'создай', 'сделай', 'заведи', 'оформи', 'open', 'create', 'make', 'raise', 'submit'];
const PR_UPDATE = ['обнови', 'актуализируй', 'update', 'refresh'];
const isPrVerb = (word, list) => !!word && (list.includes(word) || list.some((expected) => expected.length >= 5 && nearWord(word, expected)));
const PR_COUNTERS = { один: 1, одну: 1, одному: 1, одной: 1, one: 1, два: 2, две: 2, two: 2, три: 3, three: 3, четыре: 4, four: 4 };
const PR_MODIFIERS = /^(?:там|туда|ещ[её]|отдельн[а-яё]*|разн[а-яё]+|нов[а-яё]+|существующ[а-яё]+|открыт[а-яё]+|готов[а-яё]+|there|(?:a|an|the)|separate|existing|open|new|both|кажд[а-яё]*|об[ае]|\d+|один|одну|одному|одной|два|две|три|четыре|one|two|three|four)(?=$|\s)\s*/iu;
const PR_UNCERTAIN = /(?<![\p{L}\p{N}_])(?:если|при необходимости|можно ли|стоит ли|как|например|пример|цитата|проверь|оцени|обсуди|объясни|или|if|optionally|as needed|for example|whether|how|should we|can we|check|explain|discuss|or)(?![\p{L}\p{N}_])/iu;
const PR_DENY = /(?:^|\s)(?:не|без|no|never|don't|do not|without)(?=$|\s)/iu;
const PR_DISTRIBUTE = /(?:\b(?:for|per|into|to)\s+(?:each|every|all)\b|(?:^|\s)(?:в|для|на)\s+кажд[а-яё]+(?=$|\s))/iu;
const PR_TWO = /(?:туда\s+и\s+туда|(?:^|\s)(?:в|для|на)?\s*об[ае](?=$|\s)|\bboth\b)/iu;
const PR_ADDRESS = /^\s+(?:в|на|для|to|into|against|for)\s+[`"«]?/iu;
const EDIT_LEAD = /^(?:(?:пожалуйста|please|теперь|да)[\s,]+)*(?:исправ\S*|поправ\S*|почин\S*|реализ\S*|добав\S*|внес\S*|сдела\S*\s+(?:новую\s+)?(?:правку|изменение|фикс|хотфикс)|make\s+(?:a\s+)?(?:change|fix)|fix|implement|add|patch)(?=$|[\s,.:!?])/iu;
const PR_CONNECTOR = /(?:^|\s)(?:и|затем|потом|and|then)\s*$/iu;
const PR_LEAD = /^(?:(?:пожалуйста|please|потом|затем|then|и|and|да|пока|теперь|but|но|только)\s+)*(?:(?:не|never|don't|do not)\s+(?:(?:нужно|надо)\s+)?)?$/iu;
const PR_HOLD = /(?:^|[\s,;.])(?:(?:ничего|сам|пока|только)\s+)*не\s+публику[а-яё]*(?:\s+пока)?(?=$|[\s,;.])|(?:^|\s)(?:do not|don't)\s+publish(?:\s+yet)?(?=$|[\s,;.])/iu;
export const releaseContextReply = (text) => /^(?:да[,\s]+|yes[,\s]+)?(?:туда\s+и\s+туда|в\s+обе(?:\s+ветки)?|(?:to\s+)?both(?:\s+branches)?)[.!]*$/iu.test(text.trim());

export function blocksReleaseAuthority(text) {
  const clean = withoutQuotedProse(text).trim();
  return !clean || /\?\s*$/u.test(clean) || /^[\/!$>]/u.test(clean) ||
    PR_UNCERTAIN.test(clean) || PR_HOLD.test(clean) || NEGATED_BRANCH.test(clean) || /(?:только\s+сравни|ничего\s+не\s+(?:делай|публикуй)|не\s+(?:надо|нужно|открыва\S*|создава\S*|перенос\S*|публику\S*)|без\s+(?:PR|ПР)|do not|don't|never|without)/iu.test(clean) ||
    /(?:^|\s)(?:написано|упомяни|процитируй|переведи|says|said|quote|mention|translate)(?=$|\s|:)/iu.test(clean) ||
    (text !== clean && [...text.matchAll(PR_OBJECT)].length > [...clean.matchAll(PR_OBJECT)].length);
}

export function authorizesLocalTargetAdjustment(text) {
  const clean = withoutQuotedProse(text).trim();
  return (EDIT_LEAD.test(clean) || TRANSFER.test(clean) && ACTION.test(clean)) &&
    /(?<![\p{L}\p{N}_])(?:ветк[а-яё]*|цел[а-яё]*|перенос[а-яё]*|branches?|targets?)(?![\p{L}\p{N}_])/iu.test(clean);
}
const FROM = /(?:^|[\s,;.:])(?:из|от|от\s+ветки|на\s+базе|from|based\s+on|base\s*[:=])\s*[`"«]?$/iu;
const PRIMARY = /(?:^|[\s,;.:])(?:сначала(?:\s+(?:в|на))?|(?:основн[а-яё]*|первичн[а-яё]*)\s*(?:ветка\s*)?[:=—-]?|primary\s*(?:branch\s*)?[:=—-]?|(?:start|first)\s+(?:in|on|with))\s*[`"«]?$/iu;
const NEGATED_BRANCH = /(?:^|\s)(?:не\s+(?:перенос[а-яё]*|перенес[а-яё]*|трога[а-яё]*|меня[а-яё]*|прав[а-яё]*)|(?:do not|don't|never)\s+(?:port|backport|change|touch|edit))(?=$|\s)/iu;
const REFERENCE_ADDRESS = /(?:^|\s)(?:ссылк[а-яё]*\s+на|упоминани[а-яё]*\s+о|(?:references?|links?)\s+to)\s+[`"«]?$/iu;

const distinct = (items) => [...new Set(items)];
const branchName = (ref) => ref.replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, '').replace(/[.]+$/, '');
const withoutQuotedProse = (text) => text.replace(/```[\s\S]*?(?:```|$)|^\s*>[^\r\n]*|«[^»]+»|"[^"\r\n]+"|`[^`\r\n]+`/gmu,
  (quote) => /^(?:«[\p{L}\p{N}_.\/-]+»|"[\p{L}\p{N}_.\/-]+"|`[\p{L}\p{N}_.\/-]+`)$/u.test(quote) ? quote : quote.replace(/[^\r\n]/g, ' '));

export async function targetBranchHeads(repoPath) {
  const { stdout } = await git.git(repoPath, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)', 'refs/heads', 'refs/remotes/origin']);
  return new Map(stdout.split(/\r?\n/).map(line => line.split('\t'))
    .filter(([ref, , type, symbolic]) => ref && type === 'commit' && !symbolic)
    .map(([ref, sha]) => [ref, sha]));
}

async function localBranches(repoPath) {
  return distinct([...await targetBranchHeads(repoPath)].map(([ref]) => branchName(ref))).filter(ref => ref !== 'HEAD');
}

/** Release branches of one repository: [{ name: 'release/1.54.0', version: [1, 54, 0] }] (local and origin, deduped). */
export async function releaseBranches(repoPath) {
  return releaseVersions(await localBranches(repoPath).catch(() => []));
}

const releaseVersions = (branches) => branches.flatMap((name) => {
  const version = name.match(BRANCH_RE)?.[1];
  return version ? [{ name, version: version.split('.').map(Number) }] : [];
});

/** «rel154» → "1.54", «rel1541» → "1.54.1", «rel54» → "54"; anything else as written. */
function versionOf(phrase, digits) {
  if (!/^rel\d+$/i.test(phrase.replace(/\s+/g, '')) || digits.includes('.')) return digits;
  if (digits.length === 3) return `${digits[0]}.${digits.slice(1)}`;
  if (digits.length === 4) return `${digits[0]}.${digits.slice(1, 3)}.${digits[3]}`;
  return digits;
}

/** The references in a text: [{ phrase, version }] + onlyRelease («только в релиз …»). */
export function findReleaseRefs(text) {
  const s = String(text ?? '');
  const refs = [];
  for (const m of s.matchAll(REF_RE)) refs.push({ phrase: m[0], version: versionOf(m[0], m[1]) });
  return { refs, onlyRelease: /только\s+в\s+релиз|only\s+(?:in(?:to)?\s+)?release/i.test(s) };
}

function requestedRefs(text) {
  const exact = [...text.matchAll(BRANCH_NAME)].map((m) => ({ phrase: m[0], exact: branchName(m[0]), index: m.index }));
  for (const m of text.matchAll(NAMED_BRANCH)) {
    const name = m[1] ?? m[2];
    if (m[2] && !/(?:^|\s)(?:в|на|из|от|into|to|in|on|from|primary)\s*[:=]?\s*$/iu.test(text.slice(0, m.index))) continue;
    if (m[2] && /\.(?:md|tsx?|jsx?|json|ya?ml|css|html|java|py|go|rs|xml|txt)$/iu.test(name)) continue;
    if (!name || /^(?:release|rel|релиз|hotfix)$/iu.test(name)) continue;
    exact.push({ phrase: name, exact: branchName(name), index: m.index + m[0].lastIndexOf(name) });
  }
  const versions = [...text.matchAll(REF_RE)].filter((m) => !exact.some((r) => m.index >= r.index && m.index < r.index + r.phrase.length))
    .map((m) => ({ phrase: m[0], version: versionOf(m[0], m[1]), index: m.index }));
  return [...exact, ...versions].sort((a, b) => a.index - b.index)
    .filter((r, i, all) => all.findIndex((other) => other.index === r.index) === i);
}

// A branch mentioned as the baseline of a task does not select a repository.
// Only bind an action to a target in its own clause. If there is no such
// action, leave the original text, files and project scope to normal routing.
function targetIntent(text, refs, directive) {
  let edit = false, transfer = false, narrow = false, additional = false;
  for (const ref of refs) {
    const before = text.slice(0, ref.index).split(/[,;\r\n]|[.!?](?=\s|$)/u).at(-1).trimStart();
    const address = before.replace(/(?:ветк[а-яё]*|branch)\s*[:=—-]?\s*[`"«]?$/iu, '');
    if (PRIMARY.test(before) || FROM.test(address) || NEGATED_BRANCH.test(before) || REFERENCE_ADDRESS.test(address)) continue;
    const directed = /(?:^|\s)(?:в|на|для|to|into|in|on|for|against)\s+[`"«]?$/iu.test(address);
    const named = !!(ref.version || ref.family || ref.exact?.includes('/') || address !== before);
    const bareAddress = address.replace(/[\s:`"«]+$/u, '');
    if (directed && /(?:^|\s)(?:только|only)\s+\S+\s+[`"«]?$/iu.test(address)) narrow = true;
    if (directed && /^(?:ещ[её]|также|also)\s+\S+\s+[`"«]?$/iu.test(address)) additional = true;
    if (TRANSFER.test(before) && (directed || TRANSFER.test(bareAddress.split(/\s+/u).at(-1)))) transfer = true;
    if ((EDIT_LEAD.test(before) && (directed || named && EDIT_LEAD.exec(bareAddress)?.[0] === bareAddress)) ||
        (directive && (directed || !address.trim())) ||
        (directed && named && ACTION.test(before))) edit = true;
  }
  return { edit, transfer, narrow, additional };
}

function publicationIntent(text, refs, directive) {
  const mentioned = new Set();
  const commands = [];
  let leadingDenial = false;
  const sentences = /[^;!?\r\n]+?(?:[;!?\r\n]|\.(?=\s|$)|$)/gu;
  for (const { 0: sentence, index } of text.matchAll(sentences)) {
    for (const object of sentence.matchAll(PR_OBJECT)) {
      const before = sentence.slice(0, object.index);
      const after = sentence.slice(object.index + object[0].length);
      const clause = before.split(',').at(-1).trim();
      const address = after.split(',')[0];
      const direction = PR_ADDRESS.test(address);
      const start = index + object.index + object[0].length;
      const named = direction ? refs.filter((ref) => ref.index >= start && ref.index < start + address.length) : [];
      named.forEach((ref) => mentioned.add(ref));
      if (sentence.endsWith('?') || PR_UNCERTAIN.test(before) || PR_UNCERTAIN.test(after)) continue;

      const words = clause.toLowerCase().split(/\s+/u);
      const quantifierWords = [];
      while (words.length && PR_MODIFIERS.test(words.at(-1)) && words.at(-1) !== 'open') quantifierWords.unshift(words.pop());
      const verb = words.at(-1);
      const distribution = PR_DISTRIBUTE.test(after);
      const distributed = /^(?:по|per)$/iu.test(verb) && (words.length === 1 && (directive || distribution || EDIT_LEAD.test(text) || TRANSFER.test(before)) || isPrVerb(words.at(-2), PR_CREATE));
      const channel = /(?:^|\s)(?:через|via|with)\s*$/iu.test(words.join(' ')) && (words.length === 1 || ACTION.test(clause));
      const countToken = quantifierWords.find((word) => Object.hasOwn(PR_COUNTERS, word) || /^\d+$/.test(word));
      const count = countToken == null ? null : PR_COUNTERS[countToken] ?? Number(countToken);
      const shorthand = !verb && count !== null && (directive || !before.trim() || ACTION.test(text));
      const action = isPrVerb(verb, PR_UPDATE) ? 'update'
        : distributed || channel || shorthand || isPrVerb(verb, PR_CREATE) || verb === 'opne' ? 'create' : null;
      const negative = PR_DENY.test(clause) && (action || /(?:^|\s)(?:без|without|no)(?=$|\s)/iu.test(clause) ||
        /^(?:открыва|создава|дела|публику|завод|оформ)[а-яё]*$/iu.test(verb));
      if (!action && !negative) continue;
      const lead = words.slice(0, distributed && words.length > 1 ? -2 : -1).join(' ');
      if (!PR_LEAD.test(lead ? `${lead} ` : '') && !(ACTION.test(lead) && PR_CONNECTOR.test(lead)) && !channel) continue;
      const existing = /(?:существующ|открыт|existing)/iu.test(quantifierWords.join(' '));
      if (existing && action === 'create' && !negative) continue;

      const quantifier = `${quantifierWords.join(' ')} ${after}`;
      const contextual = /(?:^|\s)(?:там|туда|there)(?=$|\s|[,.!?])/iu.test(quantifier);
      const plural = /(?:prs|пры|пров|реквесты|requests)$/iu.test(object[0]);
      const two = PR_TWO.test(quantifier);
      const all = distributed || PR_DISTRIBUTE.test(quantifier) || contextual && plural;
      if ((distributed || distribution) && count != null && count !== 1) continue;
      if (negative && index === 0 && !before.includes(',')) leadingDenial = true;
      commands.push({ action: negative ? 'deny' : action, count: (distributed || distribution ? null : count) ?? (two ? 2 : null),
        scope: named.length ? 'named' : two || all ? 'all' : direction ? 'unresolved' : count !== null || contextual ? 'context' : 'single', refs: named });
    }
  }
  const hold = PR_HOLD.exec(text);
  if (hold && !PR_UNCERTAIN.test(text)) {
    if (hold.index === 0) leadingDenial = true;
    commands.push({ action: 'deny', scope: 'all', refs: [], count: null });
  }
  return { commands, leadingDenial, workRefs: refs.filter((ref) => !mentioned.has(ref)) };
}

export function targetRequest(text, { explicit = null, directive = false, previousText, activeRelease = false } = {}) {
  if (!explicit && previousText && releaseContextReply(text)) {
    const previous = targetRequest(previousText);
    const commands = previous?.publication ?? [];
    const [command] = commands;
    const canApply = commands.length === 1 && ['create', 'update'].includes(command.action) &&
      !command.refs.length && command.count == null && ['single', 'context'].includes(command.scope);
    if (canApply || previous?.transfer && !commands.length) {
      return { refs: [], ordered: false, transfer: !!previous.transfer, operation: previous.transfer ? 'port' : command.action === 'update' ? 'update' : 'publish',
        publication: canApply ? [{ ...command, count: 2, scope: 'all' }] : [], contextual: true };
    }
    return null;
  }
  const clean = withoutQuotedProse(text.trim().split(/\r?\n\r?\n(?:Вложения|Вставленный текст):/u, 1)[0]).trim();
  const publishNow = /^(?:(?:а\s+)?теперь\s+|now\s+)?(?:опубликуй|publish(?:\s+them)?)[.!]*$/iu.test(clean);
  const updateBoth = /^(?:(?:а\s+)?теперь\s+|now\s+)?(?:обнови\s+об[ае]|update\s+both)[.!]*$/iu.test(clean);
  if (!explicit && (publishNow || updateBoth)) return { refs: [], ordered: false, operation: publishNow ? 'publish' : 'update',
    publication: [{ action: publishNow ? 'create' : 'update', scope: 'all', count: updateBoth ? 2 : null, refs: [] }] };
  const question = /\?\s*$/u.test(clean) || /^(?:(?:пожалуйста|please)[\s,]+)?(?:как|зачем|почему|что|how|why|what|can\s+i|should\s+i)\s/iu.test(clean);
  const targetText = clean.replace(PR_RECORD, (record) => record.replace(/[^\r\n]/g, ' '));
  const allRefs = requestedRefs(targetText);
  for (const match of targetText.matchAll(/(?<![\p{L}\p{N}])девелоп(?:е|а)?(?![\p{L}\p{N}_/-])/giu)) {
    allRefs.push({ phrase: match[0], exact: 'develop', index: match.index });
  }
  for (const match of targetText.matchAll(/(?:^|\s)(?:в|на|из|от|in|on|to|from)\s+(релиз(?:е|а)?|release)(?![\p{L}\d./-]|\s+v?\d)/giu)) {
    allRefs.push({ phrase: match[1], family: 'release', index: match.index + match[0].lastIndexOf(match[1]) });
  }
  allRefs.sort((a, b) => a.index - b.index);
  const { commands, leadingDenial, workRefs } = publicationIntent(clean, allRefs, directive);
  const excluded = workRefs.filter((ref) => NEGATED_BRANCH.test(clean.slice(0, ref.index).split(/[;,\r\n]|[.!](?=\s|$)/u).at(-1)) ||
    /^\s*[`"»]?\s*(?:не\s+(?:надо|нужно)|is\s+not\s+needed)(?=$|[\s,.;])/iu.test(clean.slice(ref.index + ref.phrase.length)));
  const refs = workRefs.filter((ref) => !excluded.includes(ref));
  const publication = question ? [] : commands;
  const prefix = (r) => clean.slice(0, r.index);
  if (explicit) return { refs: distinct(explicit.map(branchName)).map((exact) => ({ phrase: exact, exact })), ordered: true, publication, explicit: true };
  if (/^[\/!$]|^#[\p{L}\p{N}_]/u.test(clean) || question) return null;
  const { edit, transfer: addressed, narrow, additional } = targetIntent(clean, refs, directive);
  const port = /^(?:(?:please|пожалуйста)[\s,]+)?(?:backport|forward-port|cherry-pick)(?=\s|$)/iu.test(clean);
  const transfer = addressed || additional || port ||
    (TRANSFER.test(clean) && !NEGATED_BRANCH.test(clean) && (PR_TWO.test(clean) || publication.some(p => ['all', 'context'].includes(p.scope))));
  const hotfix = /^(?:(?:пожалуйста|please|сделай|подготовь|создай|make|prepare|create|a)\s+)*(?:hotfix|хотфикс)(?=$|[\s,.;])/iu.test(clean);
  // An embedded release action can describe an example rather than a request.
  // A branch-only adjustment uses the existing syntax at the start of the message.
  const firstRef = allRefs[0];
  const firstAddress = firstRef && prefix(firstRef);
  const leadingAdjustment = firstAddress && (
    additional && /^(?:ещ[её]|также|also)\s+(?:в|на|in|to)\s*[`"«]?$/iu.test(firstAddress) ||
    narrow && (/^(?:только|only)\s+(?:в|на|in|on|to|into)\s*[`"«]?$/iu.test(firstAddress) ||
      excluded.includes(firstRef) && /^(?:в|на|in|on|to|into)\s*[`"«]?$/iu.test(firstAddress)));
  const withdrawalOnly = !edit && !transfer && !narrow && !hotfix && publication.length &&
    publication.every((command) => command.action === 'deny');
  // An embedded hold can revoke publication on a bound release without selecting targets.
  if (withdrawalOnly) {
    return activeRelease || directive || leadingDenial
      ? { refs: [], ordered: false, operation: 'publish', publication }
      : null;
  }
  if (!directive && !ACTION.test(clean) && !port && !leadingAdjustment) return null;
  if (!refs.length && !transfer && !hotfix && !publication.length) return null;
  if (!edit && !transfer && !narrow && !hotfix && !publication.length) return null;
  const primary = refs.find((r) => PRIMARY.test(prefix(r)) || /^\s*[`"»]?\s*(?:как\s+основн[а-яё]*|as\s+(?:the\s+)?primary)(?![\p{L}])/iu.test(clean.slice(r.index + r.phrase.length)))
    ?? refs.find((r) => FROM.test(prefix(r)));
  const mentioned = primary ? [primary, ...refs.filter((r) => r !== primary)] : refs;
  const seen = new Set();
  const unique = mentioned.filter((ref) => {
    const key = ref.exact ?? ref.family ?? `version:${ref.version}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const { onlyRelease } = findReleaseRefs(clean);
  const only = onlyRelease || /(?:только|only)\s+(?:в|на|in|on|to|into)\s+/iu.test(clean);
  const additive = unique.length === 1 && /(?:\b(?:also|and)|(?:^|\s)(?:и|также|ещ[её]))\s+(?:в|на|in|to)\s*[`"«]?$/iu.test(prefix(unique[0]));
  const ordered = !!primary || only || unique.length > 1 || (unique.length === 1 && !transfer && !additive);
  const operation = EDIT_LEAD.test(clean) || !transfer && !narrow && unique.length ? 'implement' : transfer || narrow ? 'port'
    : publication.some((command) => command.action === 'update') ? 'update' : 'publish';
  return { refs: unique, ordered, transfer,
    needsBase: hotfix && (!refs.length || transfer && !ordered), operation, publication, narrow: narrow && operation === 'port', excluded };
}

function resolvePublication(commands, targets, versions, priorPrs, exclusions) {
  const approved = new Set(priorPrs);
  const denied = new Set();
  const updates = new Set();
  let changed = false;
  for (const command of commands) {
    if (command.scope === 'unresolved') continue;
    const named = command.refs.map((ref) => targets.filter((target) => ref.exact ? target === ref.exact :
      versions.some((version) => version.name === target && (ref.family || fits(ref.version.split('.').map(Number), version.version)))));
    if (named.some((matches) => matches.length !== 1)) continue;
    const selected = named.length ? distinct(named.flat()) : targets.filter((target) => !exclusions.has(target));
    if (command.count != null && command.count !== selected.length) continue;
    if (command.scope === 'single' && command.action === 'create' && selected.length !== 1 ||
        command.scope === 'context' && command.count == null && selected.length !== 1) continue;
    const destination = command.action === 'update' ? updates : command.action === 'deny' ? denied : approved;
    selected.forEach((target) => destination.add(target));
    changed ||= command.action !== 'update';
  }
  return { publishTargets: changed ? targets.filter((target) => approved.has(target) && !denied.has(target)) : undefined,
    updateTargets: targets.filter((target) => updates.has(target)), deniedTargets: [...denied] };
}

/** Resolve a writable plan inside one repository using only local heads and cached origin refs. */
export async function resolveTargetPlan(request, repo, { base, previous = [], priorPrs = [], priorExclusions = [], lockedBase }) {
  const branches = await localBranches(repo.path).catch(() => []);
  const versions = releaseVersions(branches);
  const refs = request.refs.map((ref) => {
    const candidates = ref.exact ? branches.filter((branch) => branch === ref.exact)
      : ref.family ? previous.filter((branch) => versions.some((version) => version.name === branch))
      : versions.filter((branch) => fits(ref.version.split('.').map(Number), branch.version)).sort(newer).map((branch) => branch.name);
    return { phrase: ref.phrase, version: ref.version ?? ref.exact ?? ref.family, candidates, branch: candidates.length === 1 ? candidates[0] : null, repos: candidates.length ? [repo.name] : [] };
  });
  const named = refs.map((r) => r.branch).filter(Boolean);
  const targets = distinct(request.narrow && lockedBase ? [lockedBase, ...named] : request.ordered ? named : [base, ...previous.slice(1), ...named]);
  const missing = refs.filter((r) => !r.branch);
  for (const target of targets) if (!branches.includes(target)) missing.push({ phrase: target, candidates: [] });
  if (request.transfer && targets.length < 2 && !request.refs.length) missing.push({ phrase: 'ветки переноса', candidates: [] });
  if (request.needsBase && !previous.length) missing.push({ phrase: 'основа хотфикса', candidates: [] });
  const confirmed = request.explicit || named.length || previous.length;
  const exclusions = new Set(priorExclusions);
  if (request.narrow) {
    request.excluded.forEach((ref) => { if (ref.exact) exclusions.add(ref.exact); });
    if (missing.length === 0) previous.filter((target) => !named.includes(target)).forEach((target) => exclusions.add(target));
  } else if (!request.explicit) {
    named.forEach((target) => exclusions.delete(target));
  }
  const publication = resolvePublication(confirmed ? request.publication : [], targets, versions, priorPrs, exclusions);
  if (!request.narrow) publication.publishTargets?.forEach((target) => exclusions.delete(target));
  const denied = new Set([...publication.deniedTargets, ...exclusions]);
  const publishTargets = denied.size ? (publication.publishTargets ?? priorPrs).filter((target) => !denied.has(target)) : publication.publishTargets;
  return { refs, missing, targets: missing.length ? null : targets, operation: request.operation,
    publishTargets, updateTargets: publication.updateTargets, withdrawTargets: [...denied],
    publishExclusions: exclusions.size || priorExclusions.length ? [...exclusions] : undefined };
}

/** Does a branch version fit the spec? "54" = minor 54 of any major; "1.54" = that minor; "1.54.1" = exact. */
function fits(spec, v) {
  if (spec.length === 1) return v.length >= 2 ? v[1] === spec[0] : v[0] === spec[0];
  return spec.every((n, i) => v[i] === n);
}
const newer = (a, b) => {
  for (let i = 0; i < 3; i++) if ((a.version[i] ?? -1) !== (b.version[i] ?? -1)) return (b.version[i] ?? -1) - (a.version[i] ?? -1);
  return a.name.localeCompare(b.name);
};

/**
 * repos = [{ name, path }] (one workspace or every registered git repository) →
 * { refs: [{ phrase, version, branch | null, repos: [names that have it], candidates: [names, newest first] }], onlyRelease }
 */
export async function resolveReleases(text, repos) {
  const { onlyRelease } = findReleaseRefs(text);
  const refs = requestedRefs(text).filter((ref) => ref.version || /^release[/-]/iu.test(ref.exact));
  if (!refs.length) return { refs: [], onlyRelease };
  const lists = await Promise.all(repos.map(async (r) => ({ repo: r.name, branches: await releaseBranches(r.path) })));
  const out = refs.map(({ phrase, version, exact }) => {
    const spec = version?.split('.').map(Number);
    const where = new Map(); // branch name -> { name, version, repos }
    for (const { repo, branches } of lists) {
      for (const b of branches.filter((x) => exact ? x.name === exact : fits(spec, x.version))) {
        if (!where.has(b.name)) where.set(b.name, { ...b, repos: [] });
        where.get(b.name).repos.push(repo);
      }
    }
    const candidates = [...where.values()].sort(newer);
    return { phrase, version: version ?? exact, branch: candidates.length === 1 ? candidates[0].name : null,
      repos: distinct(candidates.flatMap((c) => c.repos)), candidates: candidates.map((c) => c.name) };
  });
  return { refs: out, onlyRelease };
}

/** Release branches of the repos, deduped by branch, newest first → [{ branch, version: '1.54.1', repos }] (≤ limit). */
export async function listReleases(repos, limit = 10) {
  const where = new Map();
  for (const r of repos) {
    for (const b of await releaseBranches(r.path)) {
      if (!where.has(b.name)) where.set(b.name, { ...b, repos: [] });
      where.get(b.name).repos.push(r.name);
    }
  }
  return [...where.values()].sort(newer).slice(0, limit).map((b) => ({ branch: b.name, version: b.version.join('.'), repos: b.repos }));
}

/** «rel154» for release/1.54.x: the suffix of the separate porting branch (feature/<KEY>-rel154). */
export const relSuffix = (branch) => {
  const v = branch.match(/(\d+)(?:\.(\d+))?/);
  return v ? `rel${v[1]}${v[2] ?? ''}` : 'rel';
};

export function releasePlanLine({ targets, publishTargets, updateTargets, operation }) {
  if (!targets?.length) return '';
  const [primary, ...ports] = targets;
  return [`Основная ветка: ${primary}.`, ports.length && `Перенос по порядку: ${ports.join(' → ')}.`,
    ['port', 'publish', 'update'].includes(operation) && 'Используйте готовые изменения задачи без новой правки.',
    updateTargets?.length && `Запрошено обновление существующих PR в ${updateTargets.join(', ')}. Создание новых PR этим запросом не разрешено.`,
    publishTargets?.length && `Запрошены отдельные PR в ${publishTargets.join(', ')}. Harness публикует их после обязательных проверок.`,
    'Автоматическое слияние запрещено.'].filter(Boolean).join(' ');
}
