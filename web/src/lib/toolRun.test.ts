// Run: node --test web/src/lib/toolRun.test.ts
import fs from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BackgroundShell, Message, ToolCall } from '../types.ts'
import { backgroundStatus, mcpFailure, missingToolResult, missingEditTarget, isChatTechnicalNote, isMcpStatus, mcpParts, mcpServers, runImages, stoppedToolDetails, toolKind, toolRunHeader, toolRunSummary, toolStatus, webQuery } from './toolRun.ts'

const msg = (name: string, input: unknown, status = 'ok', output: string | null = null) =>
  ({ id: Math.random().toString(36), sessionId: 's', at: 0, kind: 'tool', text: '', from: null, turn: 1, tool: { id: 't', name, input, status, output } }) as never

test('отклонённое ревью не становится успешным из-за доставки worker_done', () => {
  const output = JSON.stringify({ ok: true, accepted: false, status: 'failed', reason: 'Изменился индекс' })
  const row: Message = msg('mcp__harness__worker_done', { status: 'done' }, 'ok', output)
  const tool = row.tool!
  assert.equal(toolStatus(tool), 'error')
  assert.equal(mcpFailure(tool)?.reason, 'Изменился индекс')
  assert.equal(toolRunHeader([row], false, false).failed, 1)
  assert.equal(toolStatus({ ...tool, name: 'harness.worker_done' }), 'error')
  assert.equal(toolStatus({ ...tool, name: 'other.worker_done' }), 'ok')
  assert.equal(toolStatus({ ...tool, mcpIdentityConflict: true }), 'ok')
  assert.equal(toolStatus({ ...tool, outputTruncated: true }), 'ok')
  assert.equal(toolStatus({ ...tool, name: 'tool', mcpCall: 'harness.worker_done' }), 'error')
  assert.equal(toolStatus({ ...tool, output: '{"ok":true,"accepted":false,"status":"failed"}' }), 'error')
  assert.equal(toolStatus({ ...tool, output: '{"ok":true}' }), 'ok')
  assert.equal(toolStatus({ ...tool, output: '{"ok":true,"accepted":true,"status":"done"}' }), 'ok')
})

test('остановка показывает только ошибку завершившего ход вызова, не его аргументы', () => {
  const cause: Message = msg('mcp__harness__check_in', { text: 'private' }, 'error', 'Timeout. Bearer fake')
  const other: Message = msg('read_file', {}, 'error', 'unrelated error')
  const history = [cause, other, msg('run_shell_command', {}, 'ok', 'git ls-remote')]
  const notice = { turn: 1, sessionId: 's', stoppedToolMessageId: cause.id }
  const text = stoppedToolDetails(history, notice)
  assert.match(text, /check_in.*\nTimeout/)
  assert.doesNotMatch(text, /private|fake|unrelated|ls-remote/)
  assert.doesNotMatch(stoppedToolDetails(history, { turn: 1, sessionId: 's' }), /Timeout|unrelated/)
  assert.doesNotMatch(stoppedToolDetails(history, { ...notice, turn: 2 }), /Timeout|unrelated/)
  assert.doesNotMatch(stoppedToolDetails(history, { ...notice, sessionId: 'other' }), /Timeout|unrelated/)
  assert.doesNotMatch(stoppedToolDetails([other], notice), /unrelated/)
  assert.match(stoppedToolDetails([cause], { turn: 1, sessionId: 's' }), /Timeout/)
})

test('a trailing shell command cannot turn failed or unconfirmed Maven output into a green build', () => {
  const command = 'cd /d "C:\\Example Workspace" && "C:\\Program Files\\Maven\\bin\\mvn.cmd" -B test -Dtest=RouteTest > "C:\\Temp\\build.log" 2>&1'
  const direct: BackgroundShell = { command, state: 'completed', exitCode: 0, id: 'bg', startedAt: 1, statusFile: 'status', outputFile: null }
  assert.equal(backgroundStatus(direct), 'ok')
  const chained = { ...direct, command: command + ' & echo EXIT=%ERRORLEVEL%' }
  assert.equal(backgroundStatus(chained), 'unknown')
  assert.equal(backgroundStatus({ ...chained, state: 'running' }), 'running')
  assert.equal(backgroundStatus({ ...chained, exitCode: 1 }), 'error')
  assert.equal(backgroundStatus({ ...direct, command: 'mvn -o test | findstr result' }), 'unknown')
  assert.equal(backgroundStatus({ ...direct, command: 'mvn -o test -Dname="a & b"' }), 'ok')
  assert.equal(backgroundStatus({ ...direct, command: 'git status && echo ok' }), 'ok')
  const m: Message = msg('run_shell_command', { command: chained.command })
  m.tool!.bgShell = chained
  assert.equal(toolRunHeader([m], false, false).uncertain, 1)
  chained.buildProgress = { updatedAt: 2, tests: 6, failed: 2, errors: 0, skipped: 0, reports: 1, partial: false, lines: ['BUILD FAILURE'] }
  assert.equal(backgroundStatus(chained), 'error')
  assert.equal(toolRunHeader([m], false, false).failed, 1)
})

test('foreground and background receipts distinguish a shell exit from individual command results', () => {
  for (const [command, expected] of [
    ['cd /d "C:\\Temp" & mvn test > run.log 2>&1 & echo EXIT=%ERRORLEVEL%', 'unknown'],
    ['npm test | tee result.log', 'unknown'],
    ['first || fallback', 'unknown'],
    ['first; second', 'unknown'],
    ['first\nsecond', 'unknown'],
    ['cd repo && npm test > run.log 2>&1', 'ok'],
    ['& "C:\\tools\\run.exe" --name "A & B"', 'ok'],
    ["git log --format='a|b;c' 2>&1", 'ok'],
    ['printf "%s" "a && b"', 'ok'],
  ] as const) {
    const m: Message = msg('run_shell_command', { command })
    const tool = m.tool!
    tool.exitCode = 0
    assert.equal(toolStatus(tool), expected, command)
    assert.equal(toolRunHeader([m], false, false).uncertain, Number(expected === 'unknown'), command)
    assert.equal(backgroundStatus({ command, state: 'completed', exitCode: 0, id: 'bg', startedAt: 1, statusFile: 'status', outputFile: null }), expected, command)
    assert.equal(toolStatus({ ...tool, exitCode: 1 }), 'error')
    assert.equal(toolStatus({ ...tool, status: 'running' }), 'running')
  }
})

test('only routine session metadata moves out of the conversation', () => {
  const start = 'WorkRun 00000000-0000-4000-8000-0123456789ab. Сначала нужна проверка цели и репозитория.'
  assert.equal(isChatTechnicalNote({ kind: 'system', text: start }), true)
  assert.equal(isChatTechnicalNote({ kind: 'user', text: start }), false)
  assert.equal(isChatTechnicalNote({ kind: 'system', text: 'Модель: Demo-12' }), true)
  assert.equal(isChatTechnicalNote({ kind: 'system', text: 'Модель: Demo-12 недоступна. Выберите другую.' }), false)
  assert.equal(isChatTechnicalNote({ kind: 'system', text: 'WorkRun ожидает вашего решения' }), false)
  assert.equal(isChatTechnicalNote({ kind: 'system', text: 'План:\n✓ ответить' }), true)
  assert.equal(isChatTechnicalNote({ kind: 'system', text: 'План:\n✓ прочитать\n… проверить' }), false)
  assert.equal(isChatTechnicalNote({ kind: 'assistant', text: 'План:\n✓ ответить' }), false)
  assert.equal(isChatTechnicalNote({ kind: 'system', text: 'Разрешено автоматически: run_shell_command git status' }), false)
  assert.equal(isChatTechnicalNote({ kind: 'user', text: 'Разрешено автоматически: run_shell_command git status' }), false)
})

test('поиск в интернете отделён от локального поиска и не раскрывает секреты', () => {
  for (const name of ['WebSearch', 'google_web_search', 'GoogleSearch', 'web_search']) assert.equal(toolKind(name), 'web')
  assert.equal(toolKind('mcp__tracker__search'), 'mcp')
  assert.equal(webQuery({ search_query: [{ q: 'a' }, { q: 'b' }] }), 'a · b')
  assert.equal(webQuery({ query: 'docs?token=private' }), 'docs?token=[скрыто]')
  assert.equal(webQuery({ id: 2 }), '')
  assert.equal(toolRunSummary([msg('web_search', {}), msg('shell', {}), msg('grep_search', {})], false, '', true),
    '1 поиск в интернете · 1 команда · 1 поиск')
  assert.equal(toolRunSummary([msg('web_search', {}), msg('WebSearch', {})], true), 'Выполняет 2 поиска в интернете')
})

test('kinds cover GigaCode and Claude names', () => {
  assert.equal(toolKind('replace'), 'edit')
  assert.equal(toolKind('MultiEdit'), 'edit')
  assert.equal(toolKind('Bash'), 'shell')
  assert.equal(toolKind('run_command'), 'shell')
  assert.equal(toolKind('exec'), 'shell')
  assert.equal(toolKind('execute'), 'shell')
  assert.equal(toolKind('mcp__external__exec'), 'mcp')
  const command = { id: 'tool', name: 'custom_runner', execution: true, input: null, status: 'running' as const, output: null }
  assert.equal(toolKind(command), 'shell')
  assert.equal(toolKind({ ...command, name: 'exec', mcpCall: 'mcp__external__exec' }), 'mcp')
  assert.equal(toolKind({ ...command, mcpIdentityConflict: true }), 'mcp')
  assert.equal(toolKind('read_many_files'), 'read')
  assert.equal(toolKind('grep_search'), 'search')
  assert.equal(toolKind('mcp__playwright__browser_click'), 'mcp')
  assert.equal(toolKind('harness.worker_start'), 'agent', 'the harness helpers are sub-agents')
  assert.equal(toolKind('harness.ask'), 'mcp')
  assert.equal(toolKind('todo_write'), 'other')
  assert.equal(toolKind('ReadFile'), 'read') // recorded CLI history uses display names
  assert.equal(toolKind('SearchText'), 'search')
  assert.equal(toolKind('WriteFile'), 'edit')
  assert.deepEqual(mcpParts('mcp__playwright__browser_click'), ['Playwright', 'browser_click'])
  assert.deepEqual(mcpParts('onework.find'), ['onework', 'find'])
})

test('summary: plurals, distinct files, tense', () => {
  const run = [
    msg('replace', { file_path: '/r/a.js' }), msg('write_file', { file_path: '/r/a.js' }),
    ...Array.from({ length: 11 }, () => msg('run_shell_command', { command: 'ls' })),
    msg('mcp__x__a', {}), msg('mcp__x__b', {}), msg('mcp__y__c', {}),
    msg('read_file', { absolute_path: '/r/b.js' }), msg('read_file', { absolute_path: '/r/c.js' }),
  ]
  assert.equal(toolRunSummary(run, true), 'Редактирует 1 файл, выполняет 11 команд, делает 3 вызова MCP и читает 2 файла')
  const helpers = [{ id: 'a', tool: { name: 'mcp__harness__agent', input: {} } }, { id: 'b', tool: { name: 'harness.worker_run', input: {} } }] as never[]
  assert.equal(toolRunSummary(helpers, false), 'Запустил 2 субагента')
  assert.equal(toolRunSummary([msg('glob', {})], false), 'Сделал 1 поиск')
})

test('images from inputs and outputs', () => {
  assert.deepEqual(runImages([msg('mcp__playwright__shot', { filename: 'login.png' }, 'ok', 'Saved to C:\\tmp\\shot-2.jpeg now')]), ['login.png', 'C:\\tmp\\shot-2.jpeg'])
})

test('filenames in search hits, Git output and URLs do not become chat attachments', () => {
  assert.deepEqual(runImages([
    msg('grep_search', { pattern: 'logo.png' }, 'ok', 'README.md:4: ![](old.png)'),
    msg('run_shell_command', { command: 'git status --porcelain' }, 'ok', ' M a.svg\n?? header.jpg'),
    msg('mcp__harness__inspect_context', {}, 'ok', '{"url":"https://example.invalid/a.png"}'),
    msg('read_file', { file_path: 'assets/new logo.png' }),
  ]), ['assets/new logo.png'])
})

test('MCP status line: detected inside «Model: … · MCP: …», servers with reasons', () => {
  const line = 'Model: qwen · MCP: harness ✓, java-lsp ✗ (timeout 30 s), playwright ✓'
  assert.equal(isMcpStatus(line), true)
  assert.equal(isMcpStatus('Готово: тесты зелёные'), false)
  assert.deepEqual(mcpServers(line), [
    { name: 'harness', ok: true, reason: null },
    { name: 'java-lsp', ok: false, reason: 'timeout 30 s' },
    { name: 'playwright', ok: true, reason: null },
  ])
})

test('a background run of the built-in agent: its id and output file from the answer GigaCode gives at once', async () => {
  const { backgroundRun } = await import('./toolRun.ts')
  // the real answer (GigaCode 26.x, agent with run_in_background: true)
  const file = String.raw`C:\Users\dev\.gigacode\projects\c--users-dev-ideaprojects\subagents\fdafbe43-8b6d-49d2-ae3e-068445cbd77f\agent-Explore-1e07b28f.jsonl`
  const out = `Background agent launched successfully. task_id: Explore-1e07b28f (internal ID — do not mention to the user. Use send_message to continue this agent, or task_stop to cancel.) The agent is working in the background. You will be notified automatically when it completes. Do not duplicate this agent's work — avoid working with the same files or topics it is using. Work on non-overlapping tasks, or briefly tell the user what you launched and end your response. output_file: ${file} If asked, you can check progress before completion by using read_file or run_shell_command tail on the output file.`
  assert.deepEqual(backgroundRun(out), { taskId: 'Explore-1e07b28f', outputFile: file })
  assert.equal(backgroundRun('Готово: найдено 3 места'), null)
})

test('shell details use an explicit result, never stdout or the next call for timing', async () => {
  const { shellDetails } = await import('./toolRun.ts')
  const call = (output: string, extra = {}) => ({ id: 'tool', name: 'run_shell_command', input: { command: 'npm test' }, output, status: 'ok' as const, ...extra })
  assert.deepEqual(shellDetails(call('test output\nExit Code: 0')), { output: 'test output\nExit Code: 0', status: 'ok' })
  const framed = 'Command: npm test\nDirectory: (root)\nOutput: suite failed\nError: (none)\nExit Code: 7\nSignal: (none)\nProcess Group PGID: (none)'
  assert.deepEqual(shellDetails(call(framed)), { output: 'suite failed', status: 'error', exitCode: 7 })
  // A collapsed command needs the same status, but never needs the body or streams for the list.
  assert.deepEqual(shellDetails(call(framed), 'summary'), { output: '', status: 'error', exitCode: 7 })
  assert.deepEqual(shellDetails(call('', { status: 'running', liveOutput: 'compiling' }), 'summary'), { output: '', status: 'running' })
  const structured = call(JSON.stringify({ type: 'shell_result', version: 1, output: 'stdout', error: 'stderr',
    directory: 'D:/repo', durationMs: 200, exitCode: 2 }))
  assert.deepEqual(shellDetails(structured, 'summary'), { output: '', status: 'error', exitCode: 2, durationMs: 200 })
  assert.equal(shellDetails(structured).output, 'stdout\nstderr')
  assert.equal(shellDetails(call('done', { durationMs: 125 })).durationMs, 125)
  assert.deepEqual(shellDetails(call(JSON.stringify({ type: 'shell_result', version: 1, output: 'stdout', error: 'stderr', directory: 'D:/repo' }))), {
    output: 'stdout\nstderr', status: 'ok', directory: 'D:/repo', stdout: 'stdout', stderr: 'stderr',
  })
  assert.equal(shellDetails(call(framed.replace('npm test', 'pwd'))).exitCode, undefined)
  assert.deepEqual(shellDetails(call(framed.replace('suite failed', '(none)').replace('Code: 7', 'Code: 0'))),
    { output: '', status: 'ok', exitCode: 0 })
  assert.equal(shellDetails(call('(none)')).output, '(none)')
  assert.deepEqual(shellDetails(call('', { status: 'running', liveOutput: 'waiting --token=secret' })),
    { output: 'waiting --token=[скрыто]', status: 'running' })
})

test('a completed log search with no match does not mark the build as failed or as successful', async () => {
  const { shellDetails } = await import('./toolRun.ts')
  const command = 'ping -n 180 127.0.0.1 >nul & findstr /c:"BUILD SUCCESS" /c:"BUILD FAILURE" C:\\logs\\build.log'
  const frame = 'Command: ' + command + '\nDirectory: (root)\nOutput: (none)\nError: (none)\nExit Code: 1\nSignal: (none)\nProcess Group PGID: (none)'
  const call = (output = frame, cmd = command) => ({ id: 'tool', name: 'run_shell_command', input: { command: cmd }, output, exitCode: 1, status: 'ok' as const })
  assert.equal(shellDetails(call()).logPending, true)
  assert.equal(shellDetails(call(), 'summary').exitCode, 1)
  assert.equal(shellDetails(call(frame.replace('(root)', 'repo'))).logPending, true)
  for (const unsafe of [
    call(frame.replace('Error: (none)', 'Error: Access denied')),
    call(frame.replace('Output: (none)', 'Output: BUILD FAILURE')),
    call(frame, 'mvn test'),
    call(frame.replace('Signal: (none)', 'Signal: SIGINT')),
    call(frame + '\nextra output'),
    call(frame.replace(command, command + ' & exit 1'), command + ' & exit 1'),
    { ...call(), status: 'error' as const },
  ]) {
    assert.equal(shellDetails(unsafe).status, 'error')
    assert.equal(shellDetails(unsafe).logPending, undefined)
  }
})

test('Windows directory search reports an empty result without hiding shell errors', async () => {
  const { shellDetails } = await import('./toolRun.ts')
  const dir = '"C:\\Projects\\sample"'
  const search = 'dir /s /b /a ' + dir + ' | findstr /i "log pr42 verify"'
  const both = 'dir /b /a ' + dir + ' && ' + search
  const call = (command: string, stdout = '(empty)', err = '(none)') => ({
    id: 'tool', name: 'run_shell_command', status: 'ok' as const, input: { command }, exitCode: 1,
    output: 'Command: ' + command + '\nDirectory: (root)\nOutput: ' + stdout + '\nError: ' + err +
      '\nExit Code: 1\nSignal: (none)\nProcess Group PGID: (none)',
  })
  for (const t of [call(search), call(search, '(none)'), call(both, 'a.js\r\nsrc\r\n')]) {
    assert.equal(shellDetails(t).noMatches, true)
    assert.equal(shellDetails(t).status, 'ok')
    assert.equal(shellDetails(t, 'summary').exitCode, 1)
  }
  for (const t of [call(search, 'Access denied'), call(search, '', 'not found'), call(search + ' && exit 1'),
    call(both, 'Отказано в доступе.'), call(both, 'C:\\Projects\\sample\\log'), call('mvn test | findstr /i "log"'),
    { ...call(search), outputTruncated: true }, { ...call(search), unconfirmed: true },
    { ...call(search), output: '' }, { ...call(search), status: 'error' as const }]) {
    assert.equal(shellDetails(t).status, 'error')
    assert.equal(shellDetails(t).noMatches, undefined)
  }
})

test('tool display masks credentials without obscuring ordinary arguments', async () => {
  const { safeToolInput, safeToolText, shellCommand } = await import('./toolRun.ts')
  const input = safeToolInput({ ticket: 'QA-12', headers: { authorization: 'synthetic secret', 'X-Api-Key': 'secret2' }, password: 'secret3' })
  assert.match(input, /QA-12/)
  assert.doesNotMatch(input, /synthetic secret|secret2|secret3/)
  assert.deepEqual(runImages([msg('mcp__fixture__lookup', { token: 'private.png' })]), [])
  assert.equal(shellCommand({ cmd: '  git status\n  git log' }), '  git status\n  git log')
  assert.doesNotMatch(safeToolText('tool --token=value123 https://u:p@fixture.test'), /value123|u:p/)
})

test('mixed summaries count equivalent paths once and count individual MCP calls', () => {
  const calls = [
    msg('write_file', { path: 'src/alpha.ts' }),
    msg('replace', { path: 'D:\\Repo\\src\\ALPHA.ts' }),
    msg('replace', { path: './src/beta.ts' }),
    msg('read_many_files', { paths: ['./src/gamma.ts', 'D:/Repo/src/gamma.ts'] }),
    msg('mcp__fixture__lookup', {}), msg('mcp__fixture__lookup', {}),
  ]
  assert.equal(toolRunSummary(calls, false, 'D:/Repo'), 'Отредактировал 2 файла, сделал 2 вызова MCP и прочитал 1 файл')
})

test('служебное имя не подменяет понятное действие в чате и карточке исполнителя', async () => {
  const { harnessActionLabel } = await import('./toolRun.ts')
  assert.equal(harnessActionLabel('workspace_ops', { action: 'write' }), 'Запись файла')
  assert.equal(harnessActionLabel('workspace_ops'), 'Работа с файлами')
  assert.equal(harnessActionLabel('worker_inspect'), 'Проверка состояния исполнителя')
  assert.equal(harnessActionLabel('worker_done'), 'Отчёт исполнителя')
  assert.equal(harnessActionLabel('mcp_call'), 'Обращение к интеграции')
})

test('запись через рабочую область не считается сторонней интеграцией или успешной при отказе', async () => {
  const { toolRunHeader } = await import('./toolRun.ts')
  const save = msg('harness.workspace_ops', { action: 'write', path: 'report.md' }, 'error')
  const replace = msg('mcp__harness__workspace_ops', { action: 'replace', path: './report.md' })
  const foreign = msg('mcp__external__workspace_ops', { action: 'write', path: 'foreign.md' })
  const header = toolRunHeader([save, replace, foreign], false, false)
  assert.deepEqual(header.counts, [{ key: 'edit', count: 1 }, { key: 'mcp', count: 1 }])
  assert.equal(header.failed, 1)
  assert.doesNotMatch(header.summary, /Изменён|Изменено/)
  assert.equal(toolKind(save.tool!), 'mcp')
  assert.equal(toolRunHeader([replace], false, false).summary, 'Изменён 1 файл')
})

test('group headers use Russian forms and only preview the public integration name', async () => {
  const { toolRunHeader } = await import('./toolRun.ts')
  for (const [n, command, integration] of [
    [1, 'Выполнена 1 команда', 'Использована 1 интеграция'],
    [2, 'Выполнено 2 команды', 'Использовано 2 интеграции'],
    [5, 'Выполнено 5 команд', 'Использовано 5 интеграций'],
    [11, 'Выполнено 11 команд', 'Использовано 11 интеграций'],
    [21, 'Выполнена 21 команда', 'Использована 21 интеграция'],
  ] as const) {
    const shells = Array.from({ length: n }, () => msg('shell', { cmd: 'git status' }))
    const calls = Array.from({ length: n }, () => msg('mcp__fixture__lookup', { key: 'secret' }, 'ok', 'secret'))
    assert.equal(toolRunHeader(shells, false, false).summary, command)
    assert.equal(toolRunHeader(calls, false, false).summary, integration)
    assert.equal(toolRunHeader(calls, true, true).preview, 'Fixture / lookup')
    if (n === 2) assert.equal(toolRunHeader(calls, true, true).summary, 'Использует 2 интеграции')
  }
  assert.equal(toolRunHeader([msg('mcp__harness__plan_status', {})], true, true).preview, '')
  assert.equal(toolRunHeader([msg('shell', {}, 'ok', 'private stdout')], true, true).preview, '')
  assert.doesNotMatch(toolRunHeader([msg('shell', { command: 'node "D:\\Users\\someone\\private dir\\check.js"' })], true, true).preview, /Users|someone|private/)
})

test('mixed groups count unique files and keep failed, skipped and missing results distinct', async () => {
  const { toolRunHeader } = await import('./toolRun.ts')
  const edits = [msg('edit', { path: 'a.ts' }), msg('replace', { path: 'D:/Repo/A.ts' })]
  const ok = msg('shell', { cmd: 'git status' })
  const error = msg('shell', { cmd: 'node test.js' }, 'error')
  const group = toolRunHeader([...edits, ok, error], false, false, 'D:/Repo')
  assert.equal(group.summary, 'Изменён 1 файл и выполнено 2 команды')
  assert.equal(group.failed, 1)
  const unknown = msg('shell', {}, 'running')
  const skipped = msg('shell', {}, 'skipped')
  const uncertain = toolRunHeader([unknown, skipped, error], false, false)
  assert.deepEqual([uncertain.uncertain, uncertain.skipped, uncertain.failed], [1, 1, 1])
  assert.doesNotMatch(uncertain.summary, /Выполнено/)
  assert.doesNotMatch(toolRunHeader([msg('edit', { path: 'a.ts' }, 'error')], false, false).summary, /Изменён/)
})

test('49 calls keep all three totals, current preview and one independent error', async () => {
  const { toolRunHeader } = await import('./toolRun.ts')
  const rows: Message[] = [
    ...Array.from({ length: 10 }, () => msg('mcp__fixture__lookup', {})),
    ...Array.from({ length: 10 }, (_, i) => msg('read_file', { path: 'file-' + i })),
    ...Array.from({ length: 28 }, (_, i) => msg('shell', { cmd: 'node task-' + i }, i ? 'ok' : 'error')),
    msg('shell', { cmd: 'node --test payments-48.test.js' }, 'running'),
  ]
  const header = toolRunHeader(rows, true, true)
  assert.equal(header.summary, 'Использует 10 интеграций, читает 10 файлов и выполняет 29 команд')
  assert.equal(header.compact, '10 интеграций · чтение 10 файлов · 29 команд')
  assert.deepEqual(header.counts, [{ key: 'mcp', count: 10 }, { key: 'read', count: 10 }, { key: 'shell', count: 29 }])
  assert.equal(header.preview, 'node --test payments-48.test.js')
  assert.deepEqual([header.failed, header.liveCalls], [1, 1])
})

test('background and uncertain steps cannot be promoted to successful commands', async () => {
  const { toolRunHeader } = await import('./toolRun.ts')
  const bg = (state: string, exitCode?: number) => {
    const row: Message = msg('shell', {}, 'ok')
    row.tool!.bgShell = { state, exitCode, id: null, command: 'node task', startedAt: 1, statusFile: '' }
    return row
  }
  const pending: Message = msg('shell', {}, 'running')
  pending.tool!.unconfirmed = true
  const result = toolRunHeader([bg('lost'), bg('running'), bg('killed', 1), bg('failed', 2), pending], true, true)
  assert.deepEqual([result.pendingShells.length, result.cancelled, result.failed, result.uncertain, result.liveCalls], [1, 1, 1, 2, 0])
  assert.equal(result.summary, '5 команд')
  const conflicting: Message = msg('mcp__fixture__lookup', { key: 'secret' }, 'running')
  conflicting.tool!.mcpIdentityConflict = true
  assert.equal(toolRunHeader([conflicting], true, true).preview, '')
})

test('a growing group does not reparse a completed command receipt', async t => {
  const { toolRunHeader } = await import('./toolRun.ts')
  const output = JSON.stringify({ type: 'shell_result', version: 1, exitCode: 2, output: 'a'.repeat(50000) })
  const row: Message = msg('shell', { cmd: 'node check' }, 'ok', output)
  const parse = t.mock.method(JSON, 'parse')
  assert.equal(toolRunHeader([row], true, true).failed, 1)
  assert.equal(toolRunHeader([row, msg('shell', { cmd: 'git status' })], false, false).failed, 1)
  assert.equal(parse.mock.callCount(), 1)
  const tool: ToolCall = row.tool!
  tool.exitCode = 0
  assert.equal(toolRunHeader([row], false, false).failed, 0)
})

test('a folded shell preview stays on one redacted line', async () => {
  const { shellPreview } = await import('./toolRun.ts')
  const preview = shellPreview({ command: 'mvn test --token fixture-private ' + 'D:/repo/'.repeat(40) + '\nnext' })
  assert.equal(preview.length, 100)
  assert.ok(preview.endsWith('…'))
  assert.match(preview, /\[скрыто\]/)
  assert.doesNotMatch(preview, /fixture-private|\n|next/)
})

test('long shell arguments stay intact in details and clip only after masking', async () => {
  const { shellCommand, shellPreview } = await import('./toolRun.ts')
  const long = 'a'.repeat(16_384)
  const input = { command: 'echo ' + long }
  assert.equal(shellPreview(input), 'echo ' + 'a'.repeat(94) + '…')
  assert.equal(shellCommand(input), input.command)

  for (const [command, masked] of [
    ['echo --token "private ' + long + '" ok', 'echo --token [скрыто] ok'],
    ['curl https://user:private' + long + ':more@example.test', 'curl https://[скрыто]@example.test'],
    ['echo MY_API_KEY="private\n' + long + '" ok', 'echo MY_API_KEY=[скрыто] ok'],
  ]) {
    assert.equal(shellPreview({ cmd: command }), masked)
    assert.equal(shellCommand({ cmd: command }), masked)
  }
})

test('masking handles long compound keys with and without assignments', async () => {
  const { safeToolText } = await import('./toolRun.ts')
  const key = 'X-' + 'token_'.repeat(3000) + 'suffix'
  assert.equal(safeToolText(key), key)
  assert.equal(safeToolText('{"' + key + '":"private"}'), '{"' + key + '":[скрыто]}')
  const url = 'https://user' + ':x'.repeat(8192)
  assert.equal(safeToolText(url), url)
})

test('Ошибку Harness извлекаем из ответа, даже если перед ней весь план', () => {
  const name = 'submit_plan'
  const args = { nodes: [{ goal: 'x'.repeat(8500) + ' with response: [не ответ]' }] }
  const failure = { tool: name, code: 'ADMISSION_REJECTED', error: 'Узел выходит за границы workScope.writePaths', hint: 'Проверьте writePaths' }
  const error = { isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }] }
  const response = [{ functionResponse: { name, response: { error, content: error.content } } }]
  const output = "MCP tool 'submit_plan' reported tool error for function call: " +
    JSON.stringify({ name, args }) + ' with response: ' + JSON.stringify(response)
  const tool = { id: 'mcp', name: 'mcp__harness__submit_plan', input: args, status: 'error' as const, output }
  assert.deepEqual(mcpFailure(tool), { reason: failure.error, hint: failure.hint, code: failure.code })
  const stopped: Message = msg(tool.name, args, 'error', output)
  assert.equal(stoppedToolDetails([stopped], { turn: 1, sessionId: 's', stoppedToolMessageId: stopped.id }),
    ['submit_plan · ADMISSION_REJECTED', failure.error, failure.hint].join('\n'))
  assert.equal(mcpFailure({ ...tool, name: 'mcp__harness__assess_work' }), null)
  assert.equal(mcpFailure({ ...tool, output: output.slice(0, 300) }), null)
  assert.equal(mcpFailure({ ...tool, status: 'ok' }), null)
})

test('a missing provider result stays unknown after the turn', () => {
  const started = { id: 'tool', name: 'run_shell_command', input: { command: 'build' }, status: 'running' as const, output: null }
  assert.equal(missingToolResult(started, true), false)
  assert.equal(missingToolResult(started, false), true)
  assert.equal(missingToolResult({ ...started, status: 'ok', unconfirmed: true }, true), true)
  assert.equal(missingToolResult({ ...started, status: 'ok', unconfirmed: true }, false), true)
  assert.equal(missingToolResult({ ...started, status: 'error', output: 'Ход закончился без результата этого вызова.' }, false), true)
  assert.equal(missingToolResult({ ...started, status: 'error', output: 'Ход закончился без результата этого вызова.' }, true), true)
  assert.equal(missingToolResult({ ...started, status: 'error', output: 'permission denied' }, false), false)
  assert.equal(missingToolResult({ ...started, status: 'error', output: 'permission denied' }, true), false)
})

test('edit status preserves a pending call, a refusal, and a skipped call', () => {
  const edit = { id: 'edit', name: 'write_file', input: {}, output: null, status: 'ok' as const }
  assert.equal(toolStatus({ ...edit, exitCode: 0 }), 'ok')
  assert.equal(toolStatus({ ...edit, exitCode: 1 }), 'error')
  assert.equal(toolStatus({ ...edit, status: 'running' }), 'running')
  assert.equal(toolStatus({ ...edit, status: 'error', output: 'Synthetic refusal' }), 'error')
  assert.equal(toolStatus({ ...edit, status: 'skipped' }), 'skipped')
})

test('an unconfirmed editor exposes its one target but never the file contents or an ambiguous path', () => {
  const write = { id: 'tool', name: 'write_file', input: { file_path: 'result/final.yaml', content: 'not for display' },
    status: 'error' as const, output: 'Ход закончился без результата этого вызова.' }
  assert.equal(missingEditTarget(write, false), 'result/final.yaml')
  assert.equal(missingEditTarget({ ...write, name: 'read_file' }, false), null)
  assert.equal(missingEditTarget({ ...write, status: 'running' }, true), null)
  assert.equal(missingEditTarget({ ...write, status: 'ok' }, false), null)
  assert.equal(missingEditTarget({ ...write, input: { ...write.input, path: 'other.md' } }, false), null)
  assert.equal(missingEditTarget({ ...write, input: { path: 'first\nsecond' } }, false), null)
  assert.equal(missingEditTarget({ ...write, input: { path: 'config?token=hidden' } }, false)?.includes('hidden'), false)
})

test('OneWork failure status comes only from the matching function response', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('../../../test/fixtures/onework.tool-error.json', import.meta.url), 'utf8'))
  const tool = { id: 'mcp', name: 'mcp__onework__sbertrack_getIssue', input: { key: 'PROJ-99001' },
    status: 'error' as const, output: String(fixture.content[0].text) }
  assert.deepEqual(mcpFailure(tool), { reason: 'Задача PROJ-99001 не найдена', status: 404 })
  assert.equal(mcpFailure({ ...tool, output: 'expected 404 but got no response' }), null)
  assert.equal(mcpFailure({ ...tool, input: { key: 'OTHER-1' } }), null)
  assert.equal(mcpFailure({ ...tool, status: 'ok' }), null)
  assert.equal(mcpFailure({ ...tool, name: 'mcp__other__sbertrack_getIssue' }), null)
})

test('one mixed group counts commands, read and edited paths, and MCP calls', () => {
  const messages = [msg('read_file', { path: 'a.md' }), msg('write_file', { path: 'b.md' }),
    msg('mcp__onework__sbertrack_getIssue', {}), ...Array.from({ length: 15 }, () => msg('shell', { command: 'git status' }))]
  assert.equal(toolRunSummary(messages, false, '', true), '15 команд · чтение 1 файла · правка 1 файла · 1 вызов MCP')
})

test('command totals use nominative, while an active statement takes an object', () => {
  for (const [n, word] of [[1,'команда'],[2,'команды'],[5,'команд'],[11,'команд'],[21,'команда']] as const) {
    const tools = Array.from({length: n}, () => msg('run_shell_command', {command:'ls'}))
    assert.equal(toolRunSummary(tools, false, '', true), n + ' ' + word)
    if (n === 1) assert.equal(toolRunSummary(tools, true), 'Выполняет 1 команду')
  }
})

test('a folded group starts with a capital letter and preserves the MCP acronym', () => {
  const calls = [msg('read_file', { path: 'README.md' }), msg('mcp__test__search', {})]
  assert.equal(toolRunSummary(calls, false, '', true), 'Чтение 1 файла · 1 вызов MCP')
})
