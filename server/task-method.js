import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.js';

const profiles = ['FAST', 'STANDARD', 'STRICT'];
const independent = new Set(['transaction', 'concurrency', 'migration', 'security', 'public-contract', 'first-critical', 'requested-cross-review']);
const strictRisks = new Set([...independent, 'production-config', 'cross-module', 'data-loss', 'delivery-semantics', 'breaking-contract', 'scope-expansion']);
const aliases = { transactions: 'transaction', migrations: 'migration', 'public-api': 'public-contract', 'cross-module-change': 'cross-module', auth: 'security' };
const manifests = { java: ['pom.xml', 'build.gradle', 'build.gradle.kts'], ts: ['package.json'], python: ['pyproject.toml', 'requirements.txt', 'setup.py'] };
const win = process.platform === 'win32';

function parents(start, stop) {
  const dirs = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (dir === stop || dir === path.dirname(dir)) return dirs;
  }
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

const isFile = (file) => {
  try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
};

// Re-resolve the nearest existing component so a not-yet-created file also respects a symlink boundary.
function physical(file) {
  const dir = parents(file).find((candidate) => {
    try { return !!fs.lstatSync(candidate, { throwIfNoEntry: false }); } catch { return false; }
  });
  if (!dir) return null;
  try { return path.resolve(fs.realpathSync.native(dir), path.relative(dir, file)); } catch { return null; }
}

function marker(root, dir, names) {
  for (const folder of parents(dir, root)) {
    for (const name of names) {
      const file = path.join(folder, name);
      const real = physical(file);
      if (real && inside(root, real) && isFile(real)) return file;
    }
  }
  return null;
}

function readManifest(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 * 1024) return '';
    const bytes = Buffer.alloc(stat.size + 1);
    const count = fs.readSync(fd, bytes);
    return count === stat.size ? bytes.toString('utf8', 0, count) : '';
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function fileDomain(file) {
  const name = path.basename(file).toLowerCase();
  if (/\.(md|adoc|rst)$/u.test(name)) return 'docs';
  if (/\.java$/u.test(name)) return 'java';
  if (/\.[cm]?[jt]sx?$/u.test(name)) return 'ts';
  if (/\.pyi?$/u.test(name)) return 'python';
  if (/^(?:pom\.xml|(?:build|settings)\.gradle(?:\.kts)?)$/u.test(name)) return 'java';
  if (/^(?:package(-lock)?\.json|tsconfig.*\.json)$/u.test(name)) return 'ts';
  if (/^(?:pyproject\.toml|requirements.*\.txt|setup\.cfg)$/u.test(name)) return 'python';
  if (/\.(ya?ml|json|jsonc|toml|xml|properties|ini|sql|tf|conf)$/u.test(name) || /^(?:dockerfile|containerfile)(?:[.-]|$)/u.test(name)) return 'config';
  return 'general';
}

function taskMode(request) {
  if (request.documentationOnly === true || ['documentation-only', 'draft-sdd'].includes(request.mode)) return 'documentation-only';
  if (request.mode === 'follow-up') return 'follow-up';
  if (['sdd', 'implement-sdd'].includes(request.mode) || request.changeId) return 'sdd';
  if (['question', 'analysis'].includes(request.mode)) return 'question';
  return 'normal';
}

function riskNames(risks) {
  const raw = typeof risks === 'string' ? [risks] : Array.isArray(risks) ? risks : Object.keys(risks || {}).filter((key) => risks[key] === true);
  return new Set(raw.filter((name) => typeof name === 'string').map((name) => {
    const normalized = name.replace(/([a-z])([A-Z])/g, '$1-$2').trim().toLowerCase().replace(/[\s_]+/g, '-');
    return Object.hasOwn(aliases, normalized) ? aliases[normalized] : normalized;
  }).filter(Boolean));
}

function configRisks(name, risks) {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1.$2').toLowerCase().split(/[^a-z0-9]+/u);
  if (parts.some(part => ['security', 'auth', 'authorization', 'authentication', 'access', 'acl', 'rbac', 'permissions',
    'permission', 'roles', 'role', 'admin', 'policy', 'credentials', 'password', 'secret', 'token', 'tls', 'oauth',
    'allowlist', 'denylist', 'sandbox', 'hooks', 'command'].includes(part))) risks.add('security');
  if (parts.some(part => part === 'prod' || part === 'production')) risks.add('production-config');
  if (parts.some(part => ['openapi', 'swagger', 'schema', 'contract'].includes(part))) risks.add('public-contract');
}

function pathRisks(root, files, risks) {
  for (const file of files) {
    if (fileDomain(file) === 'docs') continue;
    const relative = path.relative(root, file).split(path.sep).join('/').toLowerCase();
    if (/(?:^|\/)(?:migrations?|liquibase|flyway|db\/migration)(?:\/|$)/u.test(relative) || /(?:^|\/)changelog[^/]*\.(?:xml|ya?ml|sql)$/u.test(relative)) risks.add('migration');
    if (/(?:^|\/)(?:openapi|swagger)(?:[./_-]|$)|\.proto$/u.test(relative)) risks.add('public-contract');
    if (/(?:^|\/)(?:auth|authorization|security|permissions?)(?:\/|[-_.]|$)/u.test(relative) ||
      /(?:authentication|authorization|permission|security)config\.[^.]+$/u.test(relative)) risks.add('security');
    if (fileDomain(file) === 'config') configRisks(path.relative(root, file), risks);
  }
}

function check(name, cwd, command, reason) {
  return { name, cwd, command, reason };
}

function javaCheck(root, manifest, files, risks, profile) {
  const cwd = path.dirname(manifest);
  const local = files.filter((file) => inside(cwd, file));
  const tests = local.filter((file) => /(?:Test|Tests)\.java$/u.test(file) && isFile(file));
  for (const file of local) {
    const rel = path.relative(cwd, file).split(path.sep).join('/');
    const main = /^src\/main\/java\/(.+)\.java$/u.exec(rel);
    if (!main) continue;
    for (const ending of ['Test.java', 'Tests.java']) {
      const test = path.join(cwd, 'src/test/java', main[1] + ending);
      if (physical(test) && inside(root, physical(test)) && isFile(test)) tests.push(test);
    }
  }
  const names = [...new Set(tests.map((file) => path.basename(file, '.java')))];
  const migration = risks.has('migration');
  const integrationRisk = ['public-contract', 'transaction', 'concurrency', 'cross-module'].some((risk) => risks.has(risk));
  const compileOnly = profile === 'FAST' || local.length > 0 && local.every((file) =>
    /(?:Dto|Mapper|Constants?)\.java$/u.test(file) || /[/\\](?:dto|mapper)[/\\]/iu.test(file));
  if (path.basename(manifest) === 'pom.xml') {
    const runner = marker(root, cwd, [win ? 'mvnw.cmd' : 'mvnw']) || (win ? 'mvn.cmd' : 'mvn');
    const checks = names.length
      ? [check('java-targeted', cwd, [runner, '-Dtest=' + names.join(','), '-DfailIfNoTests=false', 'test'], 'Найден тестовый класс для изменения. Подтвердите, что тесты действительно запускались.')]
      : compileOnly && !migration && !integrationRisk
        ? [check('java-test-compile', cwd, [runner, '-DskipTests', 'test-compile'], 'Локальная компиляция модуля; для изменения поведения отдельно нужен целевой тест.')]
        : [check('java-targeted', cwd, null, 'Определите ближайший тест поведения в этом модуле; имя класса пока не подтверждено.')];
    if (migration) checks.push(check('migration-validation', cwd, null, 'Запустите тест миграции или штатную проверку changelog проекта.'));
    if (integrationRisk) checks.push(check('java-module', cwd, [runner, 'test'], 'После целевой проверки подтвердите контракт или согласованность полным набором модуля.'));
    return checks;
  }
  const script = readManifest(manifest);
  const plugins = /(?:^|\n)\s*plugins\s*\{([^}]*)\}/u.exec(script)?.[1] || '';
  const javaPlugin = /(?:^|[\n;])\s*(?:java(?:\s*(?:[\r\n;]|$))|id\s*(?:\(\s*)?['"]java(?:-library)?['"])/u.test(plugins);
  if (!javaPlugin) return [check('gradle-verification', cwd, null, 'В build.gradle не подтверждена задача Java; используйте объявленную в проекте проверку.')];
  const runner = marker(root, cwd, [win ? 'gradlew.bat' : 'gradlew']) || (win ? 'gradle.bat' : 'gradle');
  const cases = tests.map((file) => {
    const relative = path.relative(path.join(cwd, 'src/test/java'), file);
    return relative.startsWith('..') ? path.basename(file, '.java') : relative.slice(0, -5).split(path.sep).join('.');
  });
  const result = cases.length
    ? [check('java-targeted', cwd, [runner, 'test', ...[...new Set(cases)].flatMap((name) => ['--tests', name])], 'Найдены тестовые классы и объявлен Gradle Java plugin.')]
    : [check('java-targeted', cwd, compileOnly && !migration && !integrationRisk ? [runner, 'testClasses'] : null, 'Выберите ближайший тест модуля; testClasses подтверждает только компиляцию.')];
  if (migration) result.push(check('migration-validation', cwd, null, 'Подтвердите изменённый changelog штатной проверкой проекта.'));
  if (integrationRisk) result.push(check('java-module', cwd, [runner, 'test'], 'Финальный прогон модуля после проверки изменения контракта или согласованности.'));
  return result;
}

// Read only literal package-relative selectors. The script body is never evaluated here.
function testScriptFor(file, scripts) {
  const relative = file.split(path.sep).join('/');
  let best = 'test', score = 0;
  for (const [name, script] of Object.entries(scripts)) {
    if (!/^test:[\w.-]+(?::[\w.-]+)*$/u.test(name) || typeof script !== 'string' || !script.trim()) continue;
    const args = script.match(/"[^"]*"|'[^']*'|\S+/gu) ?? [];
    if (!score && name === 'test:' + relative.split('/')[0]) { best = name; score = 1; }
    for (const arg of args.slice(1)) {
      const selector = arg.replace(/^["']|["']$/gu, '').replaceAll('\\', '/').replace(/^\.\//u, '');
      if (!/^[\w.-]/u.test(selector) || selector.startsWith('-') || selector.includes('..')) continue;
      const prefix = selector.split(/[*?{\[]/u, 1)[0].replace(/\/$/u, '');
      const exact = selector === relative || selector.length <= 512 && selector.includes('/') && path.posix.matchesGlob?.(relative, selector);
      const match = exact ? relative.length + 2 : prefix && relative.startsWith(prefix + '/') ? prefix.length + 1 : 0;
      if (match > score) { best = name; score = match; }
    }
  }
  return best;
}

function tsChecks(root, manifest, local, profile) {
  const cwd = path.dirname(manifest);
  let pkg;
  try { pkg = JSON.parse(readManifest(manifest)); } catch { pkg = {}; }
  const declaredManager = /^([a-z]+)@/u.exec(pkg?.packageManager || '')?.[1];
  const manager = ['npm', 'pnpm', 'yarn', 'bun'].includes(declaredManager) ? declaredManager
    : marker(root, cwd, ['pnpm-lock.yaml']) ? 'pnpm' : marker(root, cwd, ['yarn.lock']) ? 'yarn' : 'npm';
  const runner = win && manager !== 'bun' ? manager + '.cmd' : manager;
  const scripts = pkg?.scripts ?? {};
  const suites = new Set(local.map((file) => testScriptFor(path.relative(cwd, file), scripts)));
  if (!suites.size) suites.add('test');
  const tests = local.filter((file) => /(?:\.(?:test|spec)\.[cm]?js$|[/\\]test[/\\].+\.[cm]?js$)/u.test(file) && isFile(file));
  const nodeTests = tests.length && suites.has('test') && typeof scripts.test === 'string' && /^node\s+--test\s*$/u.test(scripts.test);
  const cmd = (name) => check('ts-' + name, cwd, [runner, 'run', name], 'Команда объявлена в package.json этого пакета.');
  const result = [];
  if (nodeTests) result.push(check('ts-targeted', cwd, ['node', '--test', ...tests], 'Найдены изменённые JS-тесты и проект использует node:test.'));
  else if (typeof scripts.typecheck === 'string') result.push(cmd('typecheck'));
  else if (typeof scripts.lint === 'string') result.push(cmd('lint'));
  for (const suite of suites) {
    if (suite === 'test' && nodeTests && profile === 'FAST') continue;
    if (typeof scripts[suite] === 'string' && scripts[suite].trim()) result.push(cmd(suite));
  }
  return result.length ? result : [check('ts-verification', cwd, null, 'Нужна адресная проверка изменённого поведения; в package.json подходящий script не объявлен.')];
}

function pythonChecks(root, manifest, files) {
  const cwd = path.dirname(manifest);
  const pytest = ['pytest.ini', 'requirements-dev.txt', 'pyproject.toml', 'requirements.txt'].some((name) => {
    const file = marker(root, cwd, [name]);
    return file && (name === 'pytest.ini' || /\bpytest\b/u.test(readManifest(file)));
  });
  const tests = files.filter((file) => inside(cwd, file) && /(?:^test_|_test\.py$)/u.test(path.basename(file)) && file.endsWith('.py') && isFile(file));
  const python = parents(cwd, root).flatMap((dir) =>
    ['.venv', 'venv'].map((env) => path.join(dir, env, win ? 'Scripts/python.exe' : 'bin/python'))).find(isFile) || 'python';
  if (tests.length && pytest) {
    return [check('python-targeted', cwd, [python, '-m', 'pytest', ...tests], 'Найдены тесты и конфигурация pytest; используйте окружение проекта.')];
  }
  return [check('python-verification', cwd, null, 'Выберите узкий тест или import smoke в окружении проекта. При смене MCP-инструмента проверьте его регистрацию.')];
}

function requirementSkills(details, hasRequirements) {
  const requirements = hasRequirements ? ['task-requirements-audit'] : [];
  if (details.designUncertain || /(?:варианты|неясн\S*|не определ[её]н\S*)[^.!?\n]{0,40}(?:дизайн|архитектур|подход)|(?:дизайн|архитектур)[^.!?\n]{0,40}(?:варианты|неясн\S*)/iu.test(details.text || '')) {
    requirements.push('brainstorming');
  }
  return requirements;
}

export function taskIntakeMethod(details) {
  return {
    guidance: { mode: taskMode(details), risks: [] },
    skillsByPhase: { requirements: requirementSkills(details, details.mode === 'draft-sdd' || details.taskRequirements === true) },
  };
}

function phaseSkills({ details, docs, sdd, tracker, reviewCount, profile, risk, groups, files }) {
  const requirements = requirementSkills(details, sdd || tracker || details.changeId || details.mode === 'draft-sdd' || details.taskRequirements === true);
  const implementation = new Set();
  const spring = !docs && [...groups].some(([manifest, domain]) => domain === 'java' && /\bspring-boot\b/u.test(readManifest(manifest)));
  if (!docs && details.independentTracks >= 2) implementation.add('dispatching-parallel-agents');
  if (!docs && profile !== 'FAST') {
    if (details.defect || /(?:^|\s)(?:исправь|почини|fix|debug|падает|сломал[ао]?)(?=\s|$)/iu.test(details.text || '')) implementation.add('systematic-debugging');
    if (risk.has('security')) implementation.add('security-and-hardening');
    if (risk.has('public-contract')) implementation.add('api-and-interface-design');
    if (spring) implementation.add('java-springboot');
    if (details.behaviorChanged === true || (details.behaviorChanged !== false && files.some((file) => ['java', 'ts', 'python'].includes(fileDomain(file))))) {
      implementation.add('test-driven-development');
    }
    if (profile === 'STRICT' && !sdd) implementation.add('writing-plans');
  }
  if (!docs && risk.has('public-contract')) implementation.add('api-and-interface-design');
  if (!docs && risk.has('security')) implementation.add('security-and-hardening');
  if (!docs && files.some((file) => /[/\\]\.github[/\\]workflows[/\\]/u.test(file))) implementation.add('ci-cd-and-automation');
  for (const [manifest, domain] of groups) {
    if (docs) break;
    if (domain === 'java') {
      implementation.add('java-junit');
      if (spring) implementation.add('java-springboot');
    } else if (domain === 'ts' && files.some((file) => /\.tsx$/u.test(file)) && /"react"\s*:/u.test(readManifest(manifest))) {
      implementation.add('vercel-react-best-practices');
    }
  }
  const review = reviewCount ? ['requesting-code-review', 'receiving-code-review'] : [];
  return { requirements, implementation: [...implementation], review, completion: ['verification-before-completion'] };
}

// Only a single scalar in a mapping is eligible. Keep the key path unambiguous, including literal dots.
function settingsMap(text, extension) {
  const values = new Map();
  function add(parts, value) {
    const key = JSON.stringify(parts);
    if (!parts.length || parts.includes('') || values.has(key)) throw new Error('Unsupported setting');
    values.set(key, value);
  }
  if (!text.trim() || text.includes('\0')) return null;
  if (extension === '.json') {
    function visit(object, parts) {
      if (!object || typeof object !== 'object' || Array.isArray(object) || !Object.keys(object).length) return add(parts, object);
      for (const [name, value] of Object.entries(object)) visit(value, [...parts, name]);
    }
    const parsed = JSON.parse(text);
    // JSON.parse silently discards duplicate keys. Require a lossless round trip apart from whitespace.
    if (JSON.stringify(parsed) !== text.replace(/"(?:\\.|[^"\\])*"|\s+/gu, s => s[0] === '"' ? s : '')) return null;
    visit(parsed, []);
    return values;
  }
  const yaml = extension === '.yaml' || extension === '.yml';
  const parents = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = /^( *)([A-Za-z0-9_.-]+) *([:=]) *(.*)$/u.exec(line);
    if (!match || match[3] !== (yaml ? ':' : '=')) return null;
    const indent = match[1].length;
    while (parents.length && parents.at(-1).indent >= indent) parents.pop();
    const value = match[4].trim();
    if (yaml && !value) {
      add([...parents.map(p => p.name), match[2]], null);
      parents.push({ name: match[2], indent });
      continue;
    }
    if (!value || indent && !parents.length || !/^[\w.-]+$/u.test(value)) return null;
    add([...parents.map(p => p.name), match[2]], value);
  }
  return values;
}

async function simpleSettingChange(cwd, file, risks, dirty) {
  const extension = path.extname(file.path).toLowerCase();
  if (!['.json', '.yaml', '.yml', '.properties', '.ini', '.toml', '.conf'].includes(extension) ||
      !cwd || path.isAbsolute(file.path)) return false;
  const root = physical(path.resolve(cwd));
  if (!root) return false;
  const target = path.resolve(root, file.path);
  if (!inside(root, target) || physical(target) !== target || !isFile(target)) return false;
  try {
    const after = settingsMap(readManifest(target), extension);
    const before = file.status === 'M' ? settingsMap((await git(root, ['cat-file', 'blob',
      'HEAD:' + path.relative(root, target).split(path.sep).join('/')], { maxBuffer: 256 * 1024 })).stdout, extension) : new Map();
    if (!before || !after) return false;
    const keys = new Set([...before.keys(), ...after.keys()]);
    const changed = [...keys].filter(key => JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)));
    // On a dirty baseline the current diff could hide a reverted permission change.
    for (const key of dirty ? keys : changed) configRisks(key, risks);
    if ([...before.values(), ...after.values()].some(value => typeof value === 'string' &&
      ['prod', 'production'].includes(value.toLowerCase()))) risks.add('production-config');
    if (dirty || changed.length !== 1 || risks.size) return false;
    const key = changed[0];
    const type = typeof after.get(key);
    return ['string', 'number', 'boolean'].includes(type) && (file.status !== 'M' || typeof before.get(key) === type);
  } catch { return false; }
}

/** files is the complete, non-service lineStats list for this candidate. Missing evidence is not an empty diff. */
export async function reviewForChanges({ files, paths = [], request = {}, priorLines = 0, ...options } = {}) {
  const changes = Array.isArray(files) ? files : null;
  const noChange = !request.hasCommit && priorLines === 0 &&
    (changes?.length === 0 || request.readOnly === true && request.behaviorChanged !== true);
  const known = changes?.length && !request.hasCommit && Number.isSafeInteger(priorLines) && priorLines >= 0 &&
    changes.every(f => typeof f?.path === 'string' && f.path.trim() && !f.service && ['M', 'A', '?'].includes(f.status) &&
      [f.x, f.y].every(flag => flag == null || [' ', 'M', 'A', '?'].includes(flag)) &&
      !(f.x && f.x !== ' ' && f.x !== '?' && f.y && f.y !== ' ') &&
      [f.added, f.removed].every(n => Number.isSafeInteger(n) && n >= 0));
  const lines = known ? changes.reduce((total, f) => total + f.added + f.removed, priorLines) : undefined;
  const actual = changes?.map(f => f?.path).filter(p => typeof p === 'string' && p.trim()) ?? [];
  const risks = riskNames(options.risks);
  const config = actual.some(file => fileDomain(file) === 'config');
  const simpleConfig = config && changes.length === 1 && lines > 0 && lines <= 20 &&
    await simpleSettingChange(options.cwd, changes[0], risks, priorLines > 0) && !request.defect &&
    paths.every(p => typeof p === 'string' && path.resolve(options.cwd, p) === path.resolve(options.cwd, actual[0]));
  const obvious = request.obvious !== false && !!known && (config ? simpleConfig : request.obvious === true);
  return selectMethod({ ...options, paths: [...paths, ...actual], risks: [...risks],
    request: { ...request, mode: request.mode === 'sdd' || request.mode === 'implement-sdd' ? 'sdd'
      : request.mode === 'follow-up' ? 'follow-up' : 'normal', documentationOnly: false,
      obvious, estimatedLines: lines } }, { noChange, unknown: !known && !noChange, simpleConfig: simpleConfig && obvious });
}

/** Preflight only. The actual change set is assessed separately by reviewForChanges. */
export function taskMethod(options = {}) {
  return selectMethod(options);
}

function selectMethod({ cwd = '.', paths = [], request = {}, risks, firstCritical = false, requestedCrossReview = false, existingProfile, profileFloor = [], preferences = {}, requiredReview = false }, observed = {}) {
  const details = typeof request === 'string' ? { text: request, mode: request.trimEnd().endsWith('?') ? 'question' : 'normal' } : request || {};
  const mode = taskMode(details);
  const docs = mode === 'documentation-only';
  const sdd = mode === 'sdd' || (mode === 'follow-up' && !!details.changeId);
  const cwdReal = physical(path.resolve(cwd)) || path.resolve(cwd);
  const root = parents(cwdReal).find((dir) => fs.existsSync(path.join(dir, '.git'))) || cwdReal;
  const resolved = new Set();
  const outside = [];
  for (const input of new Set(paths)) {
    if (typeof input !== 'string' || !input.trim()) continue;
    const absolute = path.resolve(cwdReal, input);
    const file = inside(root, absolute) ? physical(absolute) : null;
    if (file && inside(root, file)) resolved.add(file);
    else outside.push(input);
  }
  const files = [...resolved];
  const risk = riskNames(risks);
  if (firstCritical) risk.add('first-critical');
  if (requestedCrossReview) risk.add('requested-cross-review');
  if (outside.length) risk.add('scope-expansion');
  const question = mode === 'question' && risk.size === 0;
  if (!docs && !question) pathRisks(root, files, risk);

  const groups = new Map();
  const packageFiles = new Map();
  const picks = new Set();
  for (const file of files) {
    const domain = docs ? 'docs' : fileDomain(file);
    const manifest = manifests[domain] && marker(root, path.dirname(file), manifests[domain]);
    picks.add(domain);
    if (manifest) groups.set(manifest, domain);
    if (manifest && domain === 'ts') {
      if (!packageFiles.has(manifest)) packageFiles.set(manifest, []);
      packageFiles.get(manifest).push(file);
    }
  }
  if (!picks.size) {
    const rootMarkers = Object.entries(manifests).map(([domain, names]) => [domain, marker(root, cwdReal, names)]).filter(([, file]) => file);
    for (const [domain, file] of rootMarkers) { picks.add(domain); groups.set(file, domain); }
  }
  if (!question && groups.size > 1 && files.length) risk.add('cross-module');
  const actionable = [...picks].filter((domain) => domain !== 'docs');
  const domain = docs ? 'docs' : actionable.length > 1 ? 'mixed' : actionable[0] ?? (picks.has('docs') ? 'docs' : 'general');
  // Only an actual task binding or a standalone key can establish tracker context.
  const tracker = details.taskRequirements === true || !details.mode && /^[A-Z][A-Z\d]+-\d+$/u.test(details.text?.trim() ?? '');
  const narrow = files.length > 0 && files.length <= 2 &&
    Number.isFinite(details.estimatedLines) && details.estimatedLines >= 0 && details.estimatedLines <= 20;
  const small = files.length > 0 && files.length <= 2 && details.obvious === true &&
    (details.estimatedLines === undefined || narrow);
  const inherited = Math.max(-1, ...[existingProfile, ...profileFloor].map((name) =>
    profiles.indexOf(typeof name === 'string' ? name.toUpperCase() : '')));
  const preferFast = preferences.depthPreference === 'fast' && narrow && details.obvious !== false && !details.taskRequirements;
  const ambiguous = details.ambiguous === true || details.designUncertain === true;
  const specification = sdd || details.hasSpecification === true || details.openSpec === true;
  const simpleConfig = observed.simpleConfig && files.length === 1 && domain === 'config' && !risk.size &&
    !ambiguous && !specification && (details.independentTracks ?? 0) <= 1 && narrow;
  const fast = (!tracker || simpleConfig) && !ambiguous && !specification && !risk.size && (details.independentTracks ?? 0) <= 1 && (small || preferFast || (docs && files.length <= 2) ||
    (mode === 'follow-up' && inherited === 0 && files.length <= 2 && details.obvious !== false && (details.estimatedLines === undefined || narrow)));
  const minimum = preferences.depthPreference === 'thorough' ? 2 : preferences.depthPreference === 'standard' ? 1 : 0;
  const critical = sdd || [...risk].some((name) => strictRisks.has(name));
  const level = question ? 0 : Math.max(inherited, minimum, critical ? 2 : fast ? 0 : 1);
  const profile = profiles[level];
  const review = preferences.reviewPreference ?? 'auto';
  const mandatoryReview = !question && (requiredReview || critical || specification || ambiguous);
  const automatic = !observed.noChange && !(simpleConfig && profile !== 'STRICT');
  const reviewCount = [...risk].some((name) => independent.has(name)) ? 2
    : mandatoryReview || !question && automatic && (review === 'substantial' ? !small && !preferFast : review === 'auto' && level > 0) ? 1 : 0;
  const reviewReason = reviewCount > 1 ? 'По условиям задачи нужны два независимых ревью.'
    : risk.has('production-config') ? 'Изменения затрагивают настройки боевого окружения.'
    : requiredReview ? 'Для задачи назначено обязательное независимое ревью.'
    : specification ? 'Нужно сверить результат со спецификацией.'
    : ambiguous ? 'Осталась неопределённость в задаче.'
    : reviewCount && observed.unknown ? 'Точный объём изменений не подтверждён.'
    : reviewCount ? 'Объём, риски или профиль требуют независимого ревью.'
    : observed.noChange || question ? 'Нет изменений для автоматического ревью.'
    : simpleConfig ? 'Подтверждена небольшая правка одного параметра конфигурации.'
    : review === 'requested' ? 'Ревью выполняется по запросу.' : 'Достаточно проверки результата по задаче.';
  const checks = question ? [] : [check('diff', root, null, 'Сверьте итоговый диф с разрешённым объёмом и подтвердите результаты проверок после последних правок.')];
  for (const [manifest, kind] of groups) {
    if (docs || question) break;
    checks.push(...(kind === 'java' ? javaCheck(root, manifest, files, risk, profile)
      : kind === 'ts' ? tsChecks(root, manifest, packageFiles.get(manifest) ?? [], profile) : pythonChecks(root, manifest, files)));
  }
  if (!question && (docs || domain === 'docs')) checks.push(check('documentation', root, null, 'Проверьте факты, ссылки и границу документационной работы.'));
  else if (!question && picks.has('config')) {
    checks.push(check('config', root, null, 'Проверьте синтаксис, схему и цепочку ссылок. Для шлюза сверяйте изменённый ответ с реальным DTO или OpenAPI.'));
    if (files.some((file) => /[/\\]src[/\\]main[/\\]resources[/\\]/u.test(file) && marker(root, path.dirname(file), manifests.java))) {
      checks.push(check('java-context', root, null, 'Проверьте загрузку контекста приложения с изменённой конфигурацией.'));
    }
  }
  if (!question && !docs && !groups.size && !picks.has('config') && domain !== 'docs') checks.push(check('behavior', root, null, 'Выберите адресную проверку и отрицательный сценарий для изменённого поведения.'));
  if (!docs && !question && risk.has('migration') && !checks.some(({ name }) => name === 'migration-validation')) {
    checks.push(check('migration-validation', root, null, 'Используйте штатную проверку миграции и подтвердите обратимость или условия безопасного перехода.'));
  }
  const openSpec = details.openSpec ?? sdd;
  if (openSpec) {
    checks.push(check('sdd-validate', root, null, 'После кода и ревью проверьте артефакты change, если валидация доступна или обязательна. Сообщите о недоступных обязательных проверках.'));
    checks.push(check('sdd-verify', root, null, 'Сверьте реализацию с change через доступную verify. Подтвердите каждый критерий отдельно. Обязательные процедуры нельзя пропускать.'));
  }

  const express = profile === 'FAST' && mode === 'normal' && small && Number.isFinite(details.estimatedLines);
  const skillsByPhase = question ? { requirements: [], implementation: [], review: [], completion: [] }
    : phaseSkills({ details, docs, sdd: openSpec, tracker, reviewCount, profile, risk, groups, files });
  return { domain, profile, reviewCount, checks, skillsByPhase, guidance: {
    mode, express, reviewReason, automaticReview: reviewCount > 0 && !mandatoryReview, sddVerify: openSpec, risks: [...risk],
    scope: { root, outside, confirmExpansion: outside.length > 0 || risk.has('scope-expansion') },
    capability: details.capabilityImplemented ? 'preserve-and-verify' : 'implement-if-needed',
    repeatChecks: details.behaviorChanged === true || details.evidenceFresh === false || details.highOrCriticalFixed === true,
    repeatReview: reviewCount > 0 && (details.behaviorChanged === true || details.highOrCriticalFixed === true),
  } };
}
