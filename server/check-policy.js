import fs from 'node:fs';
import path from 'node:path';
import { attachmentBlock, outsideClipboard } from './clipboard-attachments.js';

export const TESTS_SKIPPED = 'Тесты пропущены по просьбе пользователя.';
export const TESTS_REQUIRED = TESTS_SKIPPED + ' Для этого этапа требуется результат проверки проекта. Этап остаётся неподтверждённым.';
export const NO_TESTS = '[harness] Пользователь запретил запуск тестов для этой работы. Это важнее обычных рекомендаций проекта. Не запускай тесты сам или через исполнителей, не повторяй прошлый прогон. Продолжи остальные порученные действия. Отметь пропуск, не выдавай тесты за пройденные. Если обязательное условие публикации не выполнено, сообщи об этом без обхода.';

// Read only direct instructions. A quote, a pasted log, or a request to
// explain an instruction must not change subsequent permissions.
const testObject = /(?:^|\s)(?:(?:все )?тесты|тестирование|(?:(?:все|запуска|прогона) )?тестов|(?:the |all |running )?tests|(?:npm|pnpm|yarn)(?:\.cmd)? (?:run )?test)(?=\s|$)/gu;
const negatedSkip = /(?:^|\s)(?:не (?:надо |нужно )?пропуск(?:ай|ать) tests|не пропусти tests|tests не (?:надо |нужно )?пропуск(?:ай|ать)|без tests (?:нельзя|не)|(?:don't|do not|never) skip tests)(?=$|\s)/u;
const skipBefore = /(?:^|\s)(?:без|пропусти(?:ть)?|пропускай|не запускай|не прогоняй|не выполняй|не гоняй|не (?:нужно|надо) (?:запускать|прогонять|выполнять|гонять)|skip|without|no|do not run|don't run|never run) tests(?=$|\s)/u;
const skipAfter = /(?:^|\s)tests (?:(?:можно |можешь )?(?:пропусти(?:ть)?|пропускай)|не (?:нужны|нужно|надо|запускай|запускать|выполняй|выполнять|гоняй|прогоняй))(?=$|\s)/u;
const runTests = /(?:^|\s)(?:(?:запусти|прогони|выполни|run) tests|tests (?:нужны|обязательны|запусти|прогони|выполни))(?=$|\s)/u;

export function testPreference(text) {
  if (typeof text !== 'string') return undefined;
  const prose = outsideClipboard(text.replace(/\r\n/g, '\n').replace(attachmentBlock, ''))
    .replace(/^[ \t]*>[^\n]*|\x60{3}[\s\S]*?(?:\x60{3}|$)|~{3}[\s\S]*?(?:~{3}|$)|\x60[^\x60\n]*\x60|«[^»]*»|“[^”]*”|"[^"\n]*"|(?<!\p{L})'[^'\n]*'/gmu, ' ')
    .normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/’/g, "'");
  let preference;
  for (const line of prose.split(/[\n;!]|[.](?=\s|$)/u)) {
    if (/^\s*(?:как|зачем|почему|объясни|пример|цитата|how|why|example|explain)(?=[:\s])/u.test(line)) continue;
    for (const part of line.split(/,|(?:^|\s)(?:но|зато|but|instead)\s+/u)) {
      if (part.includes('?') || /(?:^|\s)(?:если|например|написано|говорит|цитата|фраз[ауые]|whether|if|example|says)(?=[:\s]|$)/u.test(part)) continue;
      const phrase = part.replace(/[*_]/g, ' ').replace(/\s+/gu, ' ').trim().replace(testObject, ' tests');
      if (negatedSkip.test(phrase)) preference = false;
      else if (skipBefore.test(phrase) || skipAfter.test(phrase)) preference = true;
      else if (runTests.test(phrase)) preference = false;
    }
  }
  return preference;
}

// Inspect executable and arguments, not arbitrary mentions of commands in
// commit messages, filenames, search patterns or echoed output.
function segments(command) {
  const parts = [[]];
  for (const [part] of command.matchAll(/"[^"]*"|'[^']*'|[;&|\r\n]+|[^\s"';&|]+/g)) {
    if (/^[;&|\r\n]/.test(part)) parts.push([]);
    else parts.at(-1).push(/^["']/.test(part) ? part.slice(1, -1) : part);
  }
  return parts.filter(args => args.length);
}

const executable = token => path.win32.basename(token).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
const testTask = /^tests?(?:$|[:._-])/i;

function runsTests(argv, cwd, seen, depth) {
  if (depth > 5) return false;
  let index = 0;
  while (/^(?:[\w]+=\S*|call|env|command|exec|cross-env|corepack)$/i.test(argv[index])) index++;
  if (!argv[index]) return false;
  const command = executable(argv[index]), args = argv.slice(index + 1);
  if (/^(?:cmd|powershell|pwsh|sh|bash)$/.test(command)) {
    const pos = args.findIndex(arg => /^(?:\/[ck]|-(?:command|l?c))$/i.test(arg));
    if (pos < 0) return false;
    const nested = args.slice(pos + 1);
    return nested.length === 1 ? segments(nested[0]).some(words => runsTests(words, cwd, seen, depth + 1))
      : runsTests(nested, cwd, seen, depth + 1);
  }
  if (/^(?:npm|pnpm|yarn|bun)$/.test(command)) {
    let i = 0;
    function nextArgument() {
      while (args[i]?.startsWith('-')) {
        if (/^(?:--prefix|--workspace|-w|--cwd|--dir|-C|--filter)$/.test(args[i])) i++;
        i++;
      }
      return args[i++];
    }
    const action = nextArgument();
    if (!action) return false;
    if (/^(?:exec|dlx|x)$/.test(action)) return runsTests(args.slice(i), cwd, seen, depth + 1);
    const script = /^(?:run|run-script)$/.test(action) ? nextArgument() : action;
    if (!script) return false;
    if (testTask.test(script) || /^(?:t|tst|cit|it|install-test|install-ci-test)$/.test(action)) return true;
    if (!cwd || seen.has(script) || seen.size >= 24 || args.some(a => /^(?:--prefix|--workspace|-w|--cwd|--dir|-C|--filter)(?:=|$)/.test(a))) return false;
    seen.add(script);
    try {
      const file = path.join(cwd, 'package.json');
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 1024 * 1024) return false;
      const scripts = JSON.parse(fs.readFileSync(file, 'utf8')).scripts;
      return [script, 'pre' + script, 'post' + script].some(key =>
        typeof scripts?.[key] === 'string' && segments(scripts[key]).some(words => runsTests(words, cwd, seen, depth + 1)));
    } catch { return false; }
  }
  if (command === 'npx') return runsTests(args.filter(a => !a.startsWith('-')), cwd, seen, depth + 1);
  if (/^(?:jest|vitest|mocha|pytest|phpunit|ctest|ava|nosetests)$/.test(command)) return true;
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(command) || command === 'py') return args.some((a,i) => a === '-m' && /^(?:pytest|unittest)$/.test(args[i+1]));
  if (command === 'node') {
    for (const arg of args) {
      if (arg === '--test') return true;
      if (!arg.startsWith('-') || /^(?:--|-e|-p|--eval|--print)$/.test(arg)) break;
    }
    return false;
  }
  if (/^mvnw?$/.test(command)) {
    if (args.some(a => /^-D(?:skipTests|maven\.test\.skip)(?:=true)?$/i.test(a))) return false;
    return args.some(arg => /(?:^|:)(?:test|integration-test|verify|package|install|deploy)$/i.test(arg));
  }
  if (/^gradlew?$/.test(command)) {
    const excluded = new Set();
    const tasks = [];
    for (let i = 0; i < args.length; i++) {
      if (/^(?:-x|--exclude-task)$/.test(args[i])) excluded.add(args[++i]);
      else tasks.push(args[i]);
    }
    return tasks.some(arg => !excluded.has(arg) && (/(?:^|:)(?:test|integrationTest)$/i.test(arg) ||
      !excluded.has('test') && /(?:^|:)(?:check|build)$/i.test(arg)));
  }
  if (command === 'uv' && args[0] === 'run') return runsTests(args.slice(1), cwd, seen, depth + 1);
  return /^(?:go|cargo|dotnet|make|deno|playwright|tox|rake)$/.test(command) && args.some(arg => testTask.test(arg));
}

export function testCommand(command, cwd) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const seen = new Set();
  return segments(command).some(args => runsTests(args, cwd, seen, 0));
}
