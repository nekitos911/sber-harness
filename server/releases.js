import * as git from './git.js';

const REF_RE = /(?<![\p{L}\d])(?:релиз[а-яё]*|release|rel)[\s/-]*v?(\d+(?:\.\d+){0,2})/giu; // also «release/1.54.0»
const BRANCH_RE = /^release[/-]v?(\d+(?:\.\d+){0,2})(?:[-._][\w.-]+)?$/;
const BRANCH_NAME = /(?<![\p{L}\p{N}_.:/-])(?:(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)[\p{L}\p{N}_.\/-]+|(?:release|hotfix|maintenance|support|feature|bugfix)[/-][\p{L}\p{N}_.\/-]+|develop|main|master|trunk)(?![\p{L}\p{N}_:/(-])/giu;
const NAMED_BRANCH = /(?:ветк[а-яё]*|branch)\s+[`"«]?([\p{L}\p{N}_.\/-]+)|[`"«]([\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*)[`"»]/giu;
const ACTION = /^(?:(?:пожалуйста|please|теперь|then|да)[\s,]+)*(?:исправ\S*|поправ\S*|почин\S*|обнов\S*|добав\S*|реализ\S*|сдела\S*|выполн\S*|внес\S*|возьми|доработ\S*|продолж\S*|перенес\S*|перено\S*|подгот\S*|откро\S*|созда\S*|нужно|требуется|сначала|основная\s+ветка|fix|implement|add|update|patch|port|backport|forward-port|open|create|make|apply|continue|resume|ship|hotfix|primary)(?=$|[\s,.:!?])/iu;
const TRANSFER = /(?:^|[^\p{L}\d])(?:перенес[а-яё]*|перенос[а-яё]*|портиру[а-яё]*|(?:back|forward-)?port|cherry-pick|carry)(?=$|[^\p{L}\d])/iu;
const PR = /(?:по\s+(?:отдельному\s+)?(?:PR|ПР)|(?:сдела[йть]+|откро[йть]+|созда[йть]+|заведи|оформи|open|create|make|raise|submit)\s+(?:(?:отдельн\S*|an?|one|the|separate)\s+)*(?:PRs?|ПР|pull[ -]requests?)|(?:через|via|with)\s+(?:an?\s+)?(?:PRs?|ПР|pull[ -]requests?))(?![\p{L}\d])/iu;
const NO_PR = /(?:без\s+(?:PR|ПР)|не\s+(?:нужно\s+|надо\s+)?(?:откры[а-яё]*|созда[а-яё]*|дела[а-яё]*|сдела[а-яё]*|публику[а-яё]*|завод[а-яё]*|оформ[а-яё]*)\s+(?:отдельн\S*\s+)?(?:PR|ПР|pull[ -]request)|(?:ничего|сам)\s+не\s+публику[а-яё]*|without\s+(?:an?\s+)?PRs?|(?:do not|don't|never)\s+(?:open|create|make|raise|submit|publish)\s+(?:(?:an?|one|the|separate)\s+)*(?:PRs?|pull[ -]requests?))(?![\p{L}\d])/iu;
const FROM = /(?:^|[\s,;.:])(?:из|от|от\s+ветки|на\s+базе|from|based\s+on|base\s*[:=])\s*[`"«]?$/iu;
const PRIMARY = /(?:^|[\s,;.:])(?:сначала(?:\s+(?:в|на))?|(?:основн[а-яё]*|первичн[а-яё]*)\s*(?:ветка\s*)?[:=—-]?|primary\s*(?:branch\s*)?[:=—-]?|(?:start|first)\s+(?:in|on|with))\s*[`"«]?$/iu;
const NEGATED_BRANCH = /(?:^|\s)(?:не\s+(?:перенос[а-яё]*|перенес[а-яё]*|трога[а-яё]*|меня[а-яё]*|прав[а-яё]*)|(?:do not|don't|never)\s+(?:port|backport|change|touch|edit))(?=$|\s)/iu;

const distinct = (items) => [...new Set(items)];
const branchName = (ref) => ref.replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, '').replace(/[.]+$/, '');
const withoutQuotedProse = (text) => text.replace(/```[\s\S]*?(?:```|$)|^\s*>[^\r\n]*|«[^»]+»|"[^"\r\n]+"|`[^`\r\n]+`/gmu,
  (quote) => /^(?:«[\p{L}\p{N}_.\/-]+»|"[\p{L}\p{N}_.\/-]+"|`[\p{L}\p{N}_.\/-]+`)$/u.test(quote) ? quote : ' '.repeat(quote.length));

async function localBranches(repoPath) {
  const { stdout } = await git.git(repoPath, ['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads', 'refs/remotes/origin'], { ok: [0, 128] });
  return distinct(stdout.trimEnd().split(/\r?\n/).map((line) => line.split('\t')).filter(([ref, symref]) => ref && !symref)
    .map(([ref]) => branchName(ref))).filter((ref) => ref !== 'HEAD');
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
    if (!m[1] && !/(?:^|\s)(?:в|на|из|от|into|to|in|on|from|primary)\s*[:=]?\s*$/iu.test(text.slice(0, m.index))) continue;
    if (!m[1] && /\.(?:md|tsx?|jsx?|json|ya?ml|css|html|java|py|go|rs|xml|txt)$/iu.test(name)) continue;
    if (!name || /^(?:release|rel|релиз|hotfix)$/iu.test(name)) continue;
    exact.push({ phrase: name, exact: branchName(name), index: m.index + m[0].indexOf(name) });
  }
  const versions = [...text.matchAll(REF_RE)].filter((m) => !exact.some((r) => r.index === m.index))
    .map((m) => ({ phrase: m[0], version: versionOf(m[0], m[1]), index: m.index }));
  return [...exact, ...versions].sort((a, b) => a.index - b.index)
    .filter((r, i, all) => all.findIndex((other) => other.index === r.index) === i);
}

export function targetRequest(text, { explicit = null, directive = false } = {}) {
  const clean = withoutQuotedProse(text.trim().split(/\r?\n\r?\n(?:Вложения|Вставленный текст):/u, 1)[0]).trim();
  const question = /\?\s*$/u.test(clean) || /^(?:(?:пожалуйста|please)[\s,]+)?(?:как|зачем|почему|что|how|why|what|can\s+i|should\s+i)\s/iu.test(clean);
  const clauses = clean.split(/[;,\r\n]|[.!](?=\s|$)/u);
  const refs = requestedRefs(clean).filter((ref) => !NEGATED_BRANCH.test(clean.slice(0, ref.index).split(/[;,\r\n]|[.!](?=\s|$)/u).at(-1)));
  const affirmative = clean.split(/[;\r\n]|[.!](?=\s|$)/u).some((part) =>
    PR.test(part) && !/(?:если|при необходимости|можно ли|if|optionally|as needed|for example|например)(?=$|\s|,)/iu.test(part));
  const publish = question ? null : NO_PR.test(clean) ? 'none' : affirmative ? 'all' : null;
  const prefix = (r) => clean.slice(0, r.index);
  const prTarget = refs.find((r) => /(?:PR|ПР|pull[ -]request)\s+(?:в|на|to|into|against)\s*[`"«]?$/iu.test(prefix(r)));
  const publication = publish === 'all' && prTarget ? prTarget : publish;
  if (explicit) return { refs: distinct(explicit.map(branchName)).map((exact) => ({ phrase: exact, exact })), ordered: true, explicit: true, publish: publication };
  if (/^[\/!$]|^#[\p{L}\p{N}_]/u.test(clean) || !directive && !ACTION.test(clean) || question) return null;
  const transfer = clauses.some((part) => TRANSFER.test(part) && !NEGATED_BRANCH.test(part)) &&
    (refs.length > 0 || /^(?:(?:please|пожалуйста)[\s,]+)?(?:перенеси|портируй|port|backport|forward-port|cherry-pick)(?=\s|$)/iu.test(clean));
  const hotfix = /(?:^|\s)(?:hotfix|хотфикс)(?=$|[\s,.;])/iu.test(clean);
  if (!refs.length && !transfer && !hotfix && !publish) return null;
  const primary = refs.find((r) => PRIMARY.test(prefix(r)) || /^\s*[`"»]?\s*(?:как\s+основн[а-яё]*|as\s+(?:the\s+)?primary)(?![\p{L}])/iu.test(clean.slice(r.index + r.phrase.length)))
    ?? refs.find((r) => FROM.test(prefix(r)));
  const mentioned = primary ? [primary, ...refs.filter((r) => r !== primary)] : refs;
  const seen = new Set();
  const unique = mentioned.filter((ref) => {
    const key = ref.exact ?? `version:${ref.version}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const { onlyRelease } = findReleaseRefs(clean);
  const only = onlyRelease || /(?:только|only)\s+(?:в|на|in|on|to|into)\s+/iu.test(clean);
  const additive = unique.length === 1 && /(?:\b(?:also|and)|(?:^|\s)(?:и|также|ещ[её]))\s+(?:в|на|in|to)\s*[`"«]?$/iu.test(prefix(unique[0]));
  const ordered = !!primary || only || unique.length > 1 || (unique.length === 1 && !transfer && !additive && !prTarget);
  return { refs: unique, ordered, transfer,
    needsBase: hotfix && (!refs.length || transfer && !ordered), publish: publication };
}

/** Resolve a writable plan inside one repository using only local heads and cached origin refs. */
export async function resolveTargetPlan(request, repo, { base, previous = [], priorPrs = [] }) {
  const branches = await localBranches(repo.path).catch(() => []);
  const versions = releaseVersions(branches);
  const refs = request.refs.map((ref) => {
    const candidates = ref.exact ? branches.filter((branch) => branch === ref.exact)
      : versions.filter((branch) => fits(ref.version.split('.').map(Number), branch.version)).sort(newer).map((branch) => branch.name);
    return { phrase: ref.phrase, version: ref.version ?? ref.exact, candidates, branch: candidates.length === 1 ? candidates[0] : null, repos: candidates.length ? [repo.name] : [] };
  });
  const named = refs.map((r) => r.branch).filter(Boolean);
  const targets = distinct(request.ordered ? named : [base, ...previous.slice(1), ...named]);
  const missing = refs.filter((r) => !r.branch);
  if ((!request.ordered || !refs.length) && !branches.includes(targets[0])) missing.push({ phrase: targets[0] ?? base, candidates: [] });
  if (request.transfer && targets.length < 2) missing.push({ phrase: 'ветки переноса', candidates: [] });
  if (request.needsBase && !previous.length) missing.push({ phrase: 'основа хотфикса', candidates: [] });
  const publish = request.publish;
  return { refs, missing, targets: missing.length ? null : targets,
    publishTargets: !publish ? undefined : publish === 'none' ? [] : publish === 'all' ? targets : targets.filter((branch) =>
      priorPrs.includes(branch) || (publish.exact ? branch === publish.exact : versions.some((version) =>
        version.name === branch && fits(publish.version.split('.').map(Number), version.version)))) };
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

export function releasePlanLine({ targets, publishTargets }) {
  if (!targets?.length) return '';
  const [primary, ...ports] = targets;
  return [`Основная ветка: ${primary}.`, ports.length && `Перенос по порядку: ${ports.join(' → ')}.`,
    publishTargets?.length && `Запрошены отдельные PR в ${publishTargets.join(', ')}. Harness публикует их после обязательных проверок.`,
    'Автоматическое слияние запрещено.'].filter(Boolean).join(' ');
}
