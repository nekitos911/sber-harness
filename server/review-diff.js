import { git, isCommitId, isService, startPoint } from './git.js';
import { fail, redactAgentText, truncateBytes } from './orchestration-common.js';

const instructions = /(?:^|\/)(?:AGENTS|GIGACODE|CLAUDE|GEMINI|copilot-instructions)\.md$/i;
const profile = /(?:\b[a-z]:[\\/]+users[\\/]+|(?<![\w./])\/(?:Users|home)\/)[^\\/\s"'\x60<>]+/i;
const insecure = /(?:maven\.wagon\.http\.ssl\.(?:insecure|allowall|ignore\.validity\.dates)|GIT_SSL_NO_VERIFY)\s*=\s*(?:true|1)\b|maven\.resolver\.transport\.https\.securityMode\s*=\s*insecure\b|(?:http\.sslVerify\s*=\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0)\b/i;
const prohibition = /(?:^|[\s:*])(?:запре(?:щ|т)|недопустим|нельзя|не (?:использу|добавля|задава|включа|применя|отключа|указыва|прописыва|допуска|разреша|следует)|do not\b|don't\b|never\b|forbidden\b|prohibited\b)/iu;
const safe = text => redactAgentText(text).replace(new RegExp(profile.source, 'gi'), '[профиль]').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');

function inspectInstructions(file, patch, issues) {
  let line = 0;
  let forbiddenExample = false;
  for (const row of patch.split('\n')) {
    if (row.startsWith('@@ ')) {
      line = Number(/\+(\d+)/.exec(row)?.[1]);
      forbiddenExample = false;
      continue;
    }
    if (!line || row[0] !== '+') continue;
    const text = row.slice(1);
    const banned = prohibition.test(text);
    if (!banned && !forbiddenExample && issues.size < 12) {
      const where = safe(file) + ':' + line;
      if (insecure.test(text)) issues.add(where + ' — удалите отключение проверки TLS.');
      if (profile.test(text)) issues.add(where + ' — замените абсолютный путь профиля на переносимый.');
    }
    if (!/^\s*(?:\x60{3}|~~~)/.test(text)) forbiddenExample = banned && /:\s*$/.test(text);
    line++;
  }
}

// Compare both the proposed checkout and independently staged content with the same starting commit.
export async function reviewDiff({ cwd, head }, { base, target, autoFetch, exclude = [] }) {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim();
  if (!base) {
    const ref = await startPoint(root, target, true, autoFetch);
    if (ref) base = (await git(root, ['merge-base', ref, head])).stdout.trim();
  }
  if (!isCommitId(base)) fail(409, 'Не удалось определить исходный коммит ревью.');
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const names = async args => (await git(root, args, { maxBuffer: 2 * 1024 * 1024 })).stdout.split('\0')
    .filter(file => file && !isService(file, exclude));
  const [tracked, staged, added] = await Promise.all([
    names([...diff, '--name-only', '-z', base, '--']),
    names([...diff, '--name-only', '-z', '--cached', head, '--']),
    names(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const index = new Set(staged), untracked = new Set(added);
  const files = [...new Set([...tracked, ...staged, ...added])];
  const guides = files.filter(file => instructions.test(file));
  if (guides.length > 32) fail(409, 'Слишком много изменённых инструкций для одного ревью.');
  const issues = new Set();
  const preview = [];
  for (const file of [...guides, ...files.filter(f => !instructions.test(f)).slice(0, 8)]) {
    const guide = instructions.test(file);
    if (!guide && (preview.length >= 8 || !/\.(?:md|ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|rs|css|html|sql)$/i.test(file) ||
        /(?:secret|credential|password|token|private.key)/i.test(file))) continue;
    const patch = async cached => {
      const fresh = !cached && untracked.has(file);
      const args = fresh ? ['--no-index', '--', '/dev/null', file] :
        [...(cached ? ['--cached'] : []), base, '--', ':(literal)' + file];
      const result = await git(root, [...diff, '--unified=0', ...args], { ok: fresh ? [0, 1] : [0], maxBuffer: 1024 * 1024 });
      if (guide && /^Binary files /m.test(result.stdout)) fail(409, 'Инструкция недоступна для текстового ревью.');
      if (guide) inspectInstructions(file, result.stdout, issues);
      return result.stdout;
    };
    const work = await patch(false);
    const stagedPatch = index.has(file) ? await patch(true) : '';
    if (preview.length < 8) preview.push({ file: safe(file), staged: index.has(file), untracked: untracked.has(file),
      diff: truncateBytes(safe(work), 1400), ...(stagedPatch && stagedPatch !== work && { indexDiff: truncateBytes(safe(stagedPatch), 1400) }) });
  }
  return { base, count: files.length, files: files.slice(0, 40).map(safe), preview,
    guides: guides.map(safe), issues: [...issues].slice(0, 12) };
}
