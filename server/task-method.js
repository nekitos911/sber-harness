import fs from 'node:fs';
import path from 'node:path';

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
  const text = request.text || '';
  if (request.documentationOnly || ['documentation-only', 'draft-sdd'].includes(request.mode) || /(?:sdd|спецификац\S*)[^.!?\n]{0,80}(?:без кода|без реализации)|(?:только документация|documentation.only)/iu.test(text)) return 'documentation-only';
  if (request.mode === 'follow-up') return 'follow-up';
  if (['sdd', 'implement-sdd'].includes(request.mode) || request.changeId || /openspec[/\\]changes[/\\](?!archive(?:[/\\]|$))[\w-]+|(?:реализуй|implement)\s+(?:код\s+)?(?:по\s+)?sdd\b/iu.test(text)) return 'sdd';
  if (['question', 'analysis'].includes(request.mode) || (!request.mode && /[?]\s*$/u.test(text) &&
    !/(?:^|[.!?]\s+)(?:исправь|добавь|реализуй|сделай|fix|add|implement)(?=\s|$)/iu.test(text.trimStart()))) return 'question';
  return 'normal';
}

function riskNames(risks) {
  const raw = typeof risks === 'string' ? [risks] : Array.isArray(risks) ? risks : Object.keys(risks || {}).filter((key) => risks[key] === true);
  return new Set(raw.filter((name) => typeof name === 'string').map((name) => {
    const normalized = name.replace(/([a-z])([A-Z])/g, '$1-$2').trim().toLowerCase().replace(/[\s_]+/g, '-');
    return Object.hasOwn(aliases, normalized) ? aliases[normalized] : normalized;
  }).filter(Boolean));
}

function pathRisks(root, files, risks) {
  for (const file of files) {
    if (fileDomain(file) === 'docs') continue;
    const relative = path.relative(root, file).split(path.sep).join('/').toLowerCase();
    if (/(?:^|\/)(?:migrations?|liquibase|flyway|db\/migration)(?:\/|$)/u.test(relative) || /(?:^|\/)changelog[^/]*\.(?:xml|ya?ml|sql)$/u.test(relative)) risks.add('migration');
    if (/(?:^|\/)(?:openapi|swagger)(?:[./_-]|$)|\.proto$/u.test(relative)) risks.add('public-contract');
    if (/(?:^|\/)(?:auth|authorization|security|permissions?)(?:\/|[-_.]|$)/u.test(relative) ||
      /(?:authentication|authorization|permission|security)config\.[^.]+$/u.test(relative)) risks.add('security');
    if (fileDomain(file) === 'config' && /(?:^|[/_.-])(?:prod|production)(?:[/_.-]|$)/u.test(relative)) risks.add('production-config');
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

function tsChecks(root, manifest, files, profile) {
  const cwd = path.dirname(manifest);
  let pkg;
  try { pkg = JSON.parse(readManifest(manifest)); } catch { pkg = {}; }
  const declaredManager = /^([a-z]+)@/u.exec(pkg?.packageManager || '')?.[1];
  const manager = ['npm', 'pnpm', 'yarn', 'bun'].includes(declaredManager) ? declaredManager
    : marker(root, cwd, ['pnpm-lock.yaml']) ? 'pnpm' : marker(root, cwd, ['yarn.lock']) ? 'yarn' : 'npm';
  const runner = win && manager !== 'bun' ? manager + '.cmd' : manager;
  const scripts = pkg?.scripts ?? {};
  const tests = files.filter((file) => inside(cwd, file) && /(?:\.(?:test|spec)\.[cm]?js$|[/\\]test[/\\].+\.[cm]?js$)/u.test(file) && isFile(file));
  const nodeTests = tests.length && typeof scripts.test === 'string' && /^node\s+--test(?:\s|$)/u.test(scripts.test);
  const cmd = (name) => check('ts-' + name, cwd, [runner, 'run', name], 'Команда объявлена в package.json этого пакета.');
  const result = [];
  if (nodeTests) result.push(check('ts-targeted', cwd, ['node', '--test', ...tests], 'Найдены изменённые JS-тесты и проект использует node:test.'));
  else if (typeof scripts.typecheck === 'string') result.push(cmd('typecheck'));
  else if (typeof scripts.lint === 'string') result.push(cmd('lint'));
  if ((!nodeTests || profile !== 'FAST') && typeof scripts.test === 'string') result.push(cmd('test'));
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

/** Select local verification and review requirements. Never runs a command or loads a skill. */
export function taskMethod({ cwd = '.', paths = [], request = {}, risks, firstCritical = false, requestedCrossReview = false, existingProfile, profileFloor = [], preferences = {}, requiredReview = false } = {}) {
  const details = typeof request === 'string' ? { text: request } : request || {};
  const mode = taskMode(details);
  const docs = mode === 'documentation-only';
  const sdd = mode === 'sdd' || (mode === 'follow-up' && !!details.changeId);
  const cwdReal = physical(path.resolve(cwd)) || path.resolve(cwd);
  const root = parents(cwdReal).find((dir) => fs.existsSync(path.join(dir, '.git'))) || cwdReal;
  const files = [];
  const outside = [];
  for (const input of new Set(paths)) {
    if (typeof input !== 'string' || !input.trim()) continue;
    const absolute = path.resolve(cwdReal, input);
    const file = inside(root, absolute) ? physical(absolute) : null;
    if (file && inside(root, file)) files.push(file);
    else outside.push(input);
  }
  const risk = riskNames(risks);
  if (firstCritical) risk.add('first-critical');
  if (requestedCrossReview) risk.add('requested-cross-review');
  if (outside.length) risk.add('scope-expansion');
  const question = mode === 'question' && risk.size === 0;
  if (!docs && !question) pathRisks(root, files, risk);

  const groups = new Map();
  const picks = new Set();
  for (const file of files) {
    const domain = docs ? 'docs' : fileDomain(file);
    const manifest = manifests[domain] && marker(root, path.dirname(file), manifests[domain]);
    picks.add(domain);
    if (manifest) groups.set(manifest, domain);
  }
  if (!picks.size) {
    const rootMarkers = Object.entries(manifests).map(([domain, names]) => [domain, marker(root, cwdReal, names)]).filter(([, file]) => file);
    for (const [domain, file] of rootMarkers) { picks.add(domain); groups.set(file, domain); }
  }
  if (!question && groups.size > 1 && files.length) risk.add('cross-module');
  const actionable = [...picks].filter((domain) => domain !== 'docs');
  const domain = docs ? 'docs' : actionable.length > 1 ? 'mixed' : actionable[0] ?? (picks.has('docs') ? 'docs' : 'general');
  const tracker = /\b[A-Z][A-Z\d]+-\d+\b|https?:\/\//u.test(details.text || '');
  const narrow = files.length > 0 && files.length <= 2 &&
    Number.isFinite(details.estimatedLines) && details.estimatedLines >= 0 && details.estimatedLines <= 20;
  const small = files.length > 0 && files.length <= 2 && details.obvious === true &&
    (details.estimatedLines === undefined || narrow);
  const inherited = Math.max(-1, ...[existingProfile, ...profileFloor].map((name) =>
    profiles.indexOf(typeof name === 'string' ? name.toUpperCase() : '')));
  const preferFast = preferences.depthPreference === 'fast' && narrow && details.obvious !== false && !details.taskRequirements;
  const fast = !tracker && !risk.size && (small || preferFast || (docs && files.length <= 2) ||
    (mode === 'follow-up' && inherited === 0 && files.length <= 2 && details.obvious !== false));
  const minimum = preferences.depthPreference === 'thorough' ? 2 : preferences.depthPreference === 'standard' ? 1 : 0;
  const critical = sdd || [...risk].some((name) => strictRisks.has(name));
  const level = question ? 0 : Math.max(inherited, minimum, critical ? 2 : fast ? 0 : 1);
  const profile = profiles[level];
  const review = preferences.reviewPreference ?? 'auto';
  const mandatoryReview = !question && (requiredReview || critical);
  const reviewCount = [...risk].some((name) => independent.has(name)) ? 2
    : mandatoryReview || !question && (review === 'substantial' ? !small && !preferFast : review === 'auto' && level > 0) ? 1 : 0;
  const checks = question ? [] : [check('diff', root, null, 'Сверьте итоговый диф с разрешённым объёмом и подтвердите результаты проверок после последних правок.')];
  for (const [manifest, kind] of groups) {
    if (docs || question) break;
    checks.push(...(kind === 'java' ? javaCheck(root, manifest, files, risk, profile)
      : kind === 'ts' ? tsChecks(root, manifest, files, profile) : pythonChecks(root, manifest, files)));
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
    checks.push(check('sdd-validate', root, null, 'После кода и ревью вызовите доступную opsx-validate для артефактов change. Сообщите о недоступных проверках.'));
    checks.push(check('sdd-verify', root, null, 'Сверьте реализацию с change через доступную verify. Подтвердите каждый критерий отдельно. Обязательные процедуры нельзя пропускать.'));
  }

  const express = profile === 'FAST' && mode === 'normal' && small && Number.isFinite(details.estimatedLines);
  const skillsByPhase = question ? { requirements: [], implementation: [], review: [], completion: [] }
    : phaseSkills({ details, docs, sdd: openSpec, tracker, reviewCount, profile, risk, groups, files });
  return { domain, profile, reviewCount, checks, skillsByPhase, guidance: {
    mode, express, sddVerify: openSpec, risks: [...risk], scope: { root, outside, confirmExpansion: outside.length > 0 || risk.has('scope-expansion') },
    capability: details.capabilityImplemented ? 'preserve-and-verify' : 'implement-if-needed',
    repeatChecks: details.behaviorChanged === true || details.evidenceFresh === false || details.highOrCriticalFixed === true,
    repeatReview: reviewCount > 0 && (details.behaviorChanged === true || details.highOrCriticalFixed === true),
  } };
}
