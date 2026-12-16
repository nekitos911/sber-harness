import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { taskIntakeMethod, taskMethod } from '../server/task-method.js';

const noSkills = { requirements: [], implementation: [], review: [], completion: [] };

function setup(t) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'task-method-')));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  const cwd = path.join(temp, 'repo');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  function write(relative, text = '') {
    const file = path.resolve(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return file;
  }
  return { cwd, write, method: (options) => taskMethod({ cwd, ...options }) };
}

test('FAST requires a narrow evidenced edit and keeps verification without separate review', (t) => {
  const { write, method } = setup(t);
  write('package.json', '{"scripts":{"test":"node --test","typecheck":"tsc --noEmit"}}');
  const real = write('src/format.test.js');
  const result = method({ paths: ['src/format.test.js'], request: { obvious: true, estimatedLines: 8 } });
  assert.equal(result.domain, 'ts');
  assert.equal(result.profile, 'FAST');
  assert.equal(result.reviewCount, 0);
  assert.equal(result.guidance.express, true);
  assert.deepEqual(result.skillsByPhase, noSkills);
  assert.deepEqual(result.checks.find((check) => check.name === 'ts-targeted').command, ['node', '--test', real]);
  assert.equal(result.checks.some((check) => check.name === 'ts-test'), false);
  assert.equal(method({ paths: ['src/format.test.js'], request: { obvious: true, estimatedLines: 21 } }).profile, 'STANDARD');
  assert.equal(method({ paths: ['src/format.test.js'], request: { obvious: true, estimatedLines: 8, text: 'PROJ-103' } }).profile, 'FAST');
});

test('free text never changes the method or implies a question, task binding, risk or skill', t => {
  const { write, method } = setup(t);
  write('package.json', '{"scripts":{"test":"node --test","typecheck":"tsc --noEmit"}}');
  const paths = ['src/format.ts'];
  const baseline = method({ paths });
  for (const request of ['Почему?', 'PROJ-103', 'Исправь падение Spring Boot и запроси ревью',
    { text: 'Только документация? Транзакция, миграция, React, нужны два ревью' }]) {
    assert.deepEqual(method({ paths, request }), baseline);
  }
  assert.ok(baseline.checks.some(check => check.name === 'ts-typecheck'));
  assert.deepEqual(baseline.skillsByPhase, noSkills);
  assert.deepEqual(taskIntakeMethod({ mode: 'draft-sdd', text: 'Неясен дизайн', taskRequirements: true,
    designUncertain: true }).skillsByPhase, { requirements: [] });
});

test('a structured implementation keeps its risk and checks regardless of quotes, negations or reference URLs', (t) => {
  const { write, method } = setup(t);
  write('package.json', '{"scripts":{"test":"node --test"}}');
  const request = { mode: 'normal', text: 'Исправь проверку роли пользователя.', obvious: true, estimatedLines: 1 };
  for (const mode of ['normal', 'sdd', 'follow-up']) {
    const result = method({ paths: ['src/security/auth.ts'], request: { ...request, mode,
      text: request.text + ' Уточнение «только документация» устарело.' } });
    assert.equal(result.guidance.mode, mode);
    assert.equal(result.profile, 'STRICT');
    assert.equal(result.reviewCount, 2);
    assert.ok(result.checks.some((check) => check.name === 'ts-test'));
  }
  const simple = (extra) => method({ paths: ['src/calc.ts'], request: { ...request, ...extra } });
  assert.equal(simple({ text: 'Пример https://example.invalid/a и цитата «PROJ-103»' }).profile, 'FAST');
  assert.equal(simple({ taskRequirements: true }).profile, 'STANDARD');
  assert.equal(simple({ independentTracks: 2 }).profile, 'STANDARD');
  assert.equal(method({ paths: ['src/calc.ts'], existingProfile: 'FAST',
    request: { ...request, mode: 'follow-up', estimatedLines: 100 } }).profile, 'STANDARD');
});

test('verification follows the closest package scripts and their actual paths, including TypeScript suites', (t) => {
  const { cwd, write, method } = setup(t);
  write('package.json', JSON.stringify({ scripts: {
    test: 'node --test "test/*.test.js"', 'test:web': 'node --experimental-strip-types --test "web/src/**/*.test.ts"',
    'test:unrelated': 'vitest run other', 'test:client': 'vitest run', typecheck: 'tsc --noEmit', build: 'vite build',
  } }));
  write('web/src/lib/agentsBoard.test.ts');
  write('worker/package.json', JSON.stringify({ packageManager: 'pnpm@9', scripts: {
    test: 'vitest run backend', 'test:components': 'vitest run "frontend/**/*.spec.tsx"', 'test:web': 'vitest run other',
  } }));
  write('worker/frontend/components/Badge.spec.tsx');
  const scriptNames = (paths) => method({ paths }).checks.filter((c) => c.command).map((c) => c.command.at(-1));
  assert.deepEqual(scriptNames(['web/src/lib/agentsBoard.test.ts']), ['typecheck', 'test:web']);
  assert.deepEqual(scriptNames(['web/src/lib/agentsBoard.ts']), ['typecheck', 'test:web']);
  assert.deepEqual(scriptNames(['client/main.ts']), ['typecheck', 'test:client']);
  assert.deepEqual(scriptNames(['web/src/lib/agentsBoard.ts', 'server/index.js']), ['typecheck', 'test:web', 'test']);
  assert.deepEqual(scriptNames(['worker/frontend/components/Badge.spec.tsx']), ['test:components']);
  const cmd = method({ paths: ['worker/frontend/components/Badge.spec.tsx'] }).checks.find((c) => c.command);
  assert.equal(cmd.cwd, path.join(cwd, 'worker'));
  assert.deepEqual(cmd.command, [process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', 'run', 'test:components']);
  write('worker/package.json', '{"scripts":{"test:frontend;bad":"node --test frontend/**/*.spec.tsx","build":"vite"}}');
  assert.deepEqual(scriptNames(['worker/frontend/components/Badge.spec.tsx']), []);
});

test('STANDARD preserves an implemented capability and requests fresh checks after behavior changes', (t) => {
  const { write, method } = setup(t);
  write('package.json', '{"scripts":{"typecheck":"tsc --noEmit","test":"vitest run"}}');
  const options = { paths: ['src/calc.ts'], request: { text: 'Исправь расчёт', capabilityImplemented: true, behaviorChanged: true } };
  const result = method(options);
  assert.equal(result.profile, 'STANDARD');
  assert.equal(result.reviewCount, 1);
  assert.deepEqual(result.skillsByPhase, noSkills);
  assert.equal(result.guidance.capability, 'preserve-and-verify');
  assert.equal(result.guidance.repeatChecks, true);
  assert.equal(result.guidance.repeatReview, true);
  assert.deepEqual(result.checks.filter(({ command }) => command).map(({ command }) => command.slice(1)), [['run', 'typecheck'], ['run', 'test']]);
  assert.equal(method({ ...options, request: { behaviorChanged: false, evidenceFresh: false } }).guidance.repeatReview, false);
  assert.equal(method({ ...options, request: { behaviorChanged: false, evidenceFresh: false } }).guidance.repeatChecks, true);
});

test('STRICT chooses a second independent review only for the explicit risk list', (t) => {
  const { method } = setup(t);
  const two = [
    { risks: ['transactions'] },
    { risks: { concurrency: true } },
    { paths: ['db/migration/V2__data.sql'] },
    { paths: ['src/security/permissions.ts'] },
    { paths: ['api/openapi.yaml'] },
    { firstCritical: true },
    { requestedCrossReview: true },
  ];
  for (const options of two) {
    const result = method(options);
    assert.equal(result.profile, 'STRICT', JSON.stringify(options));
    assert.equal(result.reviewCount, 2, JSON.stringify(options));
  }
  for (const options of [{ risks: ['data-loss', 'delivery-semantics'] }, { paths: ['deploy/config.prod.yaml'] }, { existingProfile: 'STRICT' }]) {
    const result = method(options);
    assert.equal(result.profile, 'STRICT');
    assert.equal(result.reviewCount, 1);
  }
  assert.equal(method({ request: { mode: 'follow-up' }, existingProfile: 'FAST' }).profile, 'FAST');
});

test('explicit SDD, documentation and question modes preserve their checks without selecting skills', (t) => {
  const { write, method } = setup(t);
  write('package.json', '{"scripts":{"test":"node --test"}}');
  write('openspec/config.yaml');
  const normal = method({ paths: ['src/calc.ts'] });
  assert.equal(normal.guidance.mode, 'normal');
  assert.equal(normal.guidance.sddVerify, false);
  const sdd = method({ paths: ['src/calc.ts'], request: { mode: 'sdd', changeId: 'calc' } });
  assert.equal(sdd.profile, 'STRICT');
  assert.equal(sdd.reviewCount, 1);
  assert.deepEqual(sdd.skillsByPhase, noSkills);
  assert.deepEqual(sdd.checks.slice(-2).map(check => check.name), ['sdd-validate', 'sdd-verify']);
  assert.equal(method({ request: { mode: 'follow-up', changeId: 'calc' } }).guidance.sddVerify, true);
  const docs = method({ paths: ['src/calc.ts'], request: { documentationOnly: true, changeId: 'calc' } });
  assert.equal(docs.domain, 'docs');
  assert.equal(docs.guidance.mode, 'documentation-only');
  assert.equal(docs.guidance.sddVerify, false);
  assert.deepEqual(docs.skillsByPhase, noSkills);
  assert.deepEqual(docs.checks.map((check) => check.name), ['diff', 'documentation']);
  assert.ok(docs.checks.every((check) => check.command === null));
  const question = method({ paths: ['server/security/auth.ts'], request: { mode: 'question', text: 'Как здесь устроена авторизация?' } });
  assert.equal(question.guidance.mode, 'question');
  assert.equal(question.reviewCount, 0);
  assert.deepEqual(question.checks, []);
  assert.ok(Object.values(question.skillsByPhase).every((list) => !list.length));
});

test('module boundaries raise the profile; paths outside the checkout stay out of checks', (t) => {
  const { cwd, write, method } = setup(t);
  write('worker/package.json', '{"scripts":{"test":"node --test"}}');
  write('ui/package.json', '{"scripts":{"typecheck":"tsc --noEmit"}}');
  const outside = write('../neighbor/package.json', '{"scripts":{"test":"never-use"}}');
  const result = method({ paths: ['worker/job.ts', 'ui/view.ts', outside] });
  assert.equal(result.profile, 'STRICT');
  assert.equal(result.reviewCount, 1);
  assert.ok(result.guidance.risks.includes('cross-module'));
  assert.ok(result.guidance.scope.confirmExpansion);
  assert.deepEqual(result.guidance.scope.outside, [outside]);
  assert.ok(result.checks.every((check) => check.cwd.startsWith(cwd)));
});

test('Java uses present wrapper and test class; a Gradle script without evidence provides a manual check', (t) => {
  const { cwd, write, method } = setup(t);
  write('pom.xml', '<project></project>');
  const wrapper = write(process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw', 'echo wrapper must not run');
  write('src/test/java/example/CalcTest.java');
  const result = method({ paths: ['src/main/java/example/Calc.java'], risks: ['transaction'] });
  assert.equal(result.domain, 'java');
  assert.equal(result.reviewCount, 2);
  assert.deepEqual(result.checks.find((check) => check.name === 'java-targeted').command,
    [wrapper, '-Dtest=CalcTest', '-DfailIfNoTests=false', 'test']);
  assert.deepEqual(result.checks.find((check) => check.name === 'java-module').command, [wrapper, 'test']);
  const dto = method({ paths: ['src/main/java/example/CalcDto.java'], request: { obvious: true, estimatedLines: 10 } });
  assert.deepEqual(dto.checks.find((check) => check.name === 'java-test-compile').command, [wrapper, '-DskipTests', 'test-compile']);
  fs.unlinkSync(path.join(cwd, 'pom.xml'));
  write('build.gradle', 'plugins { id "base" }');
  assert.ok(method({ paths: ['src/main/java/example/Calc.java'] }).checks.every((check) => check.command === null));
  write('build.gradle', 'plugins { id "java" }');
  const gradle = write(process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  assert.deepEqual(method({ paths: ['src/main/java/example/Calc.java'] }).checks.find((check) => check.name === 'java-targeted').command,
    [gradle, 'test', '--tests', 'example.CalcTest']);
});

test('Python uses a local venv and pytest only with an evidenced runner and target', (t) => {
  const { write, method } = setup(t);
  write('pyproject.toml', '[project]\n');
  write('requirements.txt', 'pytest\n');
  const python = write(process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  const target = write('tests/test_calculation.py');
  const result = method({ paths: ['calculation.py', 'tests/test_calculation.py'] });
  assert.equal(result.domain, 'python');
  assert.deepEqual(result.checks.find((check) => check.name === 'python-targeted').command, [python, '-m', 'pytest', target]);
  assert.ok(method({ paths: ['calculation.py'] }).checks.every((check) => check.command === null));
});

test('config and TS manifests without relevant scripts do not invent commands', (t) => {
  const { write, method } = setup(t);
  write('package.json', '{"scripts":{"build":"vite"}}');
  const config = method({ paths: ['settings.yaml'] });
  assert.equal(config.domain, 'config');
  assert.ok(config.checks.some((check) => check.name === 'config' && check.command === null));
  assert.ok(method({ paths: ['main.ts'] }).checks.every((check) => check.command === null));
});
