// Run: node --test web/src/lib/overview.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { backgroundActivity, backgroundActivityRunning, workerActivityState, shellActivityDetail, branchHasTask, chatDisplayTitle, commandTaskKey, bucket, childOfCall, clock, descendants, dockRows, places, plainInline, runningShells, taskHead, taskText, timeline, watchedShells, inspectorRows, workerGroup, workerResult } from './overview.ts'
import type { Message, Session } from '../types'
import { rejectedVerification, verificationRetry } from './overview.ts'

test('only the current rejected verification explains an unfinished checklist after review', () => {
  const nativeWorkflow = { phase: 'verifying', required: 7, verified: 0, reviewProgress: { required: 1, models: ['reviewer'] } }
  const owner = { id: 'lead', turnCount: 2, status: 'idle', nativeWorkflow } as Session
  const tool = { name: 'mcp__harness__workflow_verify', status: 'error', output: '{"code":"STATE_CONFLICT"}' }
  const row = { id: 'why', kind: 'tool', turn: 2, sessionId: 'lead', tool } as Message
  assert.equal(rejectedVerification(owner, [row]), 'why')
  for (const patch of [{ sessionId: 'other' }, { turn: 1 }, { tool: { ...tool, unconfirmed: true } },
    { tool: { ...tool, mcpIdentityConflict: true } }, { tool: { ...tool, name: 'mcp__other__workflow_verify' } }]) {
    assert.equal(rejectedVerification(owner, [{ ...row, ...patch } as Message]), undefined)
  }
  for (const name of ['workflow_verify', 'workflow_begin_verify']) {
    const later = { ...row, tool: { ...tool, name: 'mcp__harness__' + name, status: 'ok' } } as Message
    assert.equal(rejectedVerification(owner, [row, later]), undefined)
  }
  assert.equal(rejectedVerification({ ...owner, status: 'running' }, [row]), undefined)
  assert.equal(rejectedVerification({ ...owner, nativeWorkflow: { ...owner.nativeWorkflow!, phase: 'done' } }, [row]), undefined)
})

const s = (id: string, parentId: string | null, extra: Partial<Session> = {}) =>
  ({ id, parentId, kind: 'chat', title: id, cwd: 'C:\\p', branch: null, createdAt: 1, status: 'idle', ...extra }) as Session
const m = (id: string, kind: Message['kind'], text: string, extra: Partial<Message> = {}) =>
  ({ id, sessionId: 'a', at: Number(id.slice(1)), kind, text, from: null, tool: null, turn: 1, ...extra }) as Message

test('повтор проверки доступен только для выданной сервером попытки в свободном чате', () => {
  const workflow = { phase: 'verifying', profile: 'STANDARD', revision: 1, required: 2, verified: 0, reviewRequired: true } as const
  const owner = s('owner', null, { nativeWorkflow: { ...workflow, retryAttemptId: 'attempt' } })
  assert.equal(verificationRetry(owner), 'attempt')
  assert.equal(verificationRetry({ ...owner, nativeWorkflow: { ...owner.nativeWorkflow!, retryRequiresReview: true } }), 'attempt')
  for (const patch of [
    { nativeWorkflow: workflow }, { nativeWorkflow: { ...workflow, retryAttemptId: ' ' } },
    { status: 'running' }, { status: 'done' }, { turnClosing: true }, { stopping: true }, { startWait: 1 },
    { queued: 1 }, { executionQueued: true }, { waitingFor: 'permission' }, { openQuestionCount: 1 },
    { deferredQuestionCount: 1 }, { archived: true }, { readOnly: true }, { bgShells: ['shell'] },
    { pendingPlanQuestions: ['ask'] }, { approvalMode: 'plan' }, { report: { status: 'done', at: 1 } },
  ] satisfies Partial<Session>[]) assert.equal(verificationRetry({ ...owner, ...patch }), undefined)
})

test('worker details show only the current failure, not a previous answer or error', () => {
  const worker = s('a', null, { status: 'error', turnCount: 2 })
  const history = [m('m1', 'error', 'old'), m('m2', 'assistant', 'partial', { turn: 2 })]
  assert.equal(workerResult(worker, history), 'Причина сбоя неизвестна.')
  history.push(m('m3', 'error', 'Нет вывода за 15 с\nподробности', { turn: 2 }))
  assert.equal(workerResult(worker, history), 'Нет вывода за 15 с')
  assert.equal(workerResult({ ...worker, status: 'done' }, history), 'partial')
})

test('task text drops the harness paragraphs and a record\'s folder line', () => {
  assert.equal(taskText('[harness] Ты — субагент\n\nПочини тесты'), 'Почини тесты')
  assert.equal(taskText('C:\\Projects\\x\nСделай отчёт'), 'Сделай отчёт')
  assert.equal(taskText('C:\\Projects\\x'), 'C:\\Projects\\x', 'a path alone is the message')
})

test('a command shows its task key and title', () => {
  assert.equal(taskHead('/full-task SOWA-1', { key: 'SOWA-1', title: 'Логин' }), '/full-task SOWA-1 · Логин')
  assert.equal(taskHead('/full-task', { key: 'SOWA-1', title: 'Логин' }), '/full-task SOWA-1 · Логин')
  assert.equal(taskHead('Сделай  это\nподробно', { key: 'SOWA-1', title: 'Логин' }), 'Сделай это')
})

test('descendants: the whole tree in start order, no system chats, no loop', () => {
  const list = [s('c', 'a', { createdAt: 3 }), s('b', 'a', { createdAt: 2 }), s('d', 'b'), s('x', 'a', { system: true }), s('a', 'd')]
  assert.deepEqual(descendants(list, 'a').map((n) => `${n.s.id}${n.depth}`), ['b0', 'd1', 'c0'])
})

test('buckets and places', () => {
  assert.equal(bucket('idle', { status: 'failed', at: 1 }), 'fail')
  assert.equal(bucket('running', { status: 'done', at: 1 }), 'run')
  assert.equal(bucket('idle', null), 'done')
  const p = places([s('a', null), s('b', 'a', { cwd: 'C:/p/', branch: 'T-1' }), s('c', 'a', { worktreePath: 'C:\\w', cwd: 'C:\\w\\sub' })])
  assert.deepEqual(p.map((x) => [x.path, x.branch, x.sessions]), [['C:\\p', 'T-1', 2], ['C:\\w', null, 1]])
})

test('timeline: people, helpers, errors, commits in time order', () => {
  const list = [
    m('m1', 'user', 'Задача'),
    m('m5', 'tool', '', { tool: { id: 't', name: 'run_shell_command', input: { command: 'git commit -m x' }, output: null, status: 'ok' } }),
    m('m6', 'error', 'Упал\nподробно'),
    m('m7', 'user', 'Готово', { from: 'harness' }),
  ]
  const kid = s('k', 'a', { createdAt: 3, status: 'done', report: { status: 'done', at: 4 } })
  assert.deepEqual(timeline(list, [kid]).map((e) => `${e.kind}:${e.text}`), ['user:Задача', 'sub-start:k', 'sub-end:k', 'git:git commit -m x', 'error:Упал', 'harness:Готово'])
})

test('a managed tool receipt names the session; a prompt or progress message does not', () => {
  assert.equal(childOfCall('{"sessionId":"s9","placement":"current"}'), 's9')
  assert.equal(childOfCall('Проверь тесты'), null)
  assert.equal(childOfCall(null), null)
})

test('plain inline text of a markdown line', () => {
  assert.equal(plainInline('Перенести **модуль** `ledger/5.ts` в *новый* сервис'), 'Перенести модуль ledger/5.ts в новый сервис')
  assert.equal(plainInline('## См. [доку](http://x) и __init__.py, a * b * c'), 'См. доку и __init__.py, a * b * c')
  assert.equal(taskHead('Почини **тест** `refund`'), 'Почини тест refund')
})

test('dock: live descendants indented under a live parent, finished ones newest first', () => {
  const list = [
    s('w1', 'a', { createdAt: 2, status: 'running' }), s('r1', 'w1', { createdAt: 3, waitingFor: 'answer' }),
    s('w2', 'a', { createdAt: 4, status: 'done', finishedAt: 10 }), s('g', 'w2', { createdAt: 5, status: 'running' }),
    s('w3', 'a', { createdAt: 6, status: 'stopped', finishedAt: 20 }),
  ]
  const d = dockRows(list, 'a')
  assert.deepEqual(d.live.map((r) => `${r.s.id}${r.indent}`), ['w10', 'r11', 'g0'])
  assert.deepEqual(d.done.map((x) => x.id), ['w3', 'w2'])
})

test('command cards and overview agree on aliases, early input and MCP boundaries', () => {
  const names = ['exec', 'execute', 'run_command', 'exec_command', 'bash', 'shell', 'run_shell_command']
  const list = names.map(name => m(name, 'tool', '', { turn: 1, tool: { id: name, name, input: null,
    displayInput: { cmd: 'echo token=private-value', is_background: true }, output: null, status: 'running' } }))
  const commands = runningShells([...list, m('external', 'tool', '', { tool: { ...list[0].tool!, mcpCall: 'mcp__other__exec' } })])
  assert.deepEqual(commands.map(r => r.id), names)
  for (const command of commands) {
    assert.match(command.command, /^echo token=/)
    assert.ok(!command.command.includes('private-value'))
    assert.equal(command.background, false)
  }
  assert.equal(shellActivityDetail(list[0])?.invocation, commands[0].command)
  list[0].tool!.input = { command: 'npm test' }
  assert.equal(runningShells(list)[0].command, 'npm test')
})

test('running shells: running calls and this turn\'s background ones, not other tools', () => {
  const t = (id: string, name: string, input: object, status: 'running' | 'ok', turn = 2) =>
    m(id, 'tool', '', { turn, tool: { id, name, input, output: null, status } })
  const list = [
    t('m1', 'run_shell_command', { command: 'npm run dev', is_background: true }, 'ok', 1),
    t('m2', 'Bash', { command: 'sleep 100', run_in_background: true }, 'ok'),
    t('m3', 'run_shell_command', { command: 'git status' }, 'ok'),
    t('m4', 'read_file', { path: 'x' }, 'running'),
    t('m5', 'run_shell_command', { command: 'npm test\n--watch' }, 'running'),
  ]
  assert.deepEqual(runningShells(list).map((r) => [r.command, r.background]), [['sleep 100', true], ['npm test', false]])
})

test('a background command the harness watches: listed while its status file says it runs, in any turn; its last output line', () => {
  const sh = (id: string, state: string, turn: number) =>
    m(id, 'tool', '', { turn, tool: { id, name: 'run_shell_command', input: { command: 'x' }, output: null, status: 'ok', bgShell: { id: null, command: 'mvn test', outputFile: null, statusFile: 's', state, startedAt: 5, tail: '[INFO] Building\n[INFO] Tests run: 42\n' } } })
  const list = [sh('a', 'running', 1), sh('b', 'completed', 2), m('c', 'assistant', 'жду тесты', { turn: 2 })]
  assert.deepEqual(runningShells(list).map((r) => [r.id, r.command, r.last]), [['a', 'mvn test', '[INFO] Tests run: 42']])
  assert.deepEqual(watchedShells(list, ['a', 'b', 'gone']).map((r) => [r.id, r.at, r.background]), [['a', 5, true]])
})

test('clock', () => {
  assert.equal(clock(39_000), '39 с')
  assert.equal(clock(699_000), '11 мин 39 с')
  assert.equal(clock(7_500_000), '2 ч 05 мин')
})

test('a root /full-task finds the matching branch across repositories without a bound task', () => {
  const cmd = '/full-task https://tracker.example/units/DEMO-15?view=full also see DEMO-16'
  const keys = new Set([commandTaskKey(cmd)!])
  assert.equal(commandTaskKey(cmd), 'DEMO-15')
  assert.equal(commandTaskKey('look into DEMO-15'), undefined)
  assert.equal(branchHasTask('feature/DEMO-15-service', keys), true)
  assert.equal(branchHasTask('bugfix/demo-15', keys), true)
  assert.equal(branchHasTask('feature/DEMO-155', keys), false)
  assert.equal(branchHasTask('feature/DEMO-16', keys), false)
})

test('a bound tracker link uses the task title in chat chrome', () => {
  const task = { title: 'Сверка лимитов', externalId: 'PROJ-9', externalUrl: 'https://tracker.example/unit/PROJ-9' }
  assert.equal(chatDisplayTitle('https://tracker.example/project/unit/PROJ-9?from=board', task), task.title)
  assert.equal(chatDisplayTitle('full-task https://tracker.example/unit/PRO…', task), task.title)
  assert.equal(chatDisplayTitle('https://tracker.example/unit/PROJ-99', task), 'https://tracker.example/unit/PROJ-99')
  assert.equal(chatDisplayTitle('Сверка / повторный запуск', task), 'Сверка / повторный запуск')
})

test('inspector rows extend through the oldest item and search across all 682 paths', () => {
  const files = Array.from({ length: 682 }, (_, i) => `service/src/Controller${i}.java`)
  const text = (path: string) => path
  const last = inspectorRows(files, 700)
  assert.equal(inspectorRows(files, 32).rows.length, 32)
  assert.equal(last.rows.length, 682)
  assert.equal(last.rows.at(-1), files.at(-1))
  assert.deepEqual(inspectorRows(files, 12, ' SRC\\Controller681 ', text).rows, [files[681]])
  assert.equal(inspectorRows(files, 12, 'absent', text).total, 0)
})

test('coordinator decisions stay discoverable among the workers who wait', () => {
  const running = s('w', 'a', { status: 'running' })
  assert.equal(workerGroup(running, 'running'), 'run')
  assert.equal(workerGroup({ ...running, pendingPlanQuestions: ['q'] }, 'running'), 'wait')
  assert.equal(workerGroup({ ...running, delegatedPermissionId: 'p' }, 'running'), 'wait')
  assert.equal(workerGroup({ ...running, archived: true }, 'error'), 'fail')
  assert.equal(workerGroup(running, 'stopped'), 'stop')
})

test('activity keeps watched and explicitly requested background commands separate from foreground calls', () => {
  const sh = m('watched', 'tool', '', { turn: 1, tool: {
    id: 'tool', name: 'run_shell_command', input: {argv:['runner.exe','argument with spaces']}, output:'launch receipt', status:'ok',
    bgShell:{id:null,command:null,outputFile:null,statusFile:'s',state:'running',startedAt:100,verifiedAt:150,tail:'last line'},
  } })
  const unverified = m('unverified', 'tool', '', { turn:2, tool: {
    id:'new',name:'run_shell_command',input:{command:'check\nall',run_in_background:true},output:null,status:'ok',
  } })
  const foreground = m('foreground', 'tool', '', { turn:2, tool: {
    id:'foreground',name:'run_shell_command',input:{command:'fg'},output:null,status:'running',
  } })
  const seen = backgroundActivity([unverified, foreground], [sh], ['watched'], true)
  assert.deepEqual(seen.map((x) => [x.id,x.verifiedAt]), [['watched',150],['unverified',null]])
  assert.deepEqual(backgroundActivity([unverified, foreground], [sh], ['watched'], false).map((x) => x.id), ['watched'])
  assert.deepEqual(shellActivityDetail(sh), {
    invocation:'["runner.exe","argument with spaces"]', kind:'argv', output:'last line',
    startedAt:100, endedAt:null, exitCode:null, state:'running',
  })
  assert.equal(shellActivityDetail(unverified)?.invocation, 'check\nall')
  assert.equal(shellActivityDetail(unverified)?.output, '')
  assert.equal(shellActivityDetail(unverified)?.startedAt, null)
  assert.equal(shellActivityDetail({ ...foreground, tool: { ...foreground.tool!, liveOutput: 'Тест 1…' } })?.output, 'Тест 1…')
})

test('command details do not substitute a launch receipt for empty watched output and keep only its tail', () => {
  const record = m('bg', 'tool', '', { tool: {
    id:'bg',name:'run_shell_command',input:{command:'check'},output:'launch receipt',status:'ok',
    bgShell:{id:null,command:'check',outputFile:null,statusFile:'s',state:'failed',startedAt:100,endedAt:350,exitCode:7,tail:''},
  } })
  assert.equal(shellActivityDetail(record)?.output, '')
  assert.equal(shellActivityDetail(record)?.exitCode, 7)
  record.tool!.bgShell!.tail = 'x'.repeat(5000) + 'end'
  assert.equal(shellActivityDetail(record)?.output.length, 4000)
  assert.ok(shellActivityDetail(record)?.output.endsWith('end'))
})

test('current activity counts two verified workers and does not count a lost or stale process', () => {
  const running = s('w', 'parent', { status: 'running', phase: 'streaming', workerLiveness: { state: 'verified_running', reason: 'pid', attemptId: 'w' } })
  const acts = [
    running,
    { ...running, id: 'w2' },
    { ...running, id: 'dead', status: 'error' as const, workerLiveness: { state: 'lost' as const, reason: 'gone', attemptId: 'dead' } },
    { ...running, id: 'stale', stalled: true },
    { ...running, id: 'stopped', status: 'stopped' as const },
    { ...running, id: 'waiting', waitingFor: 'answer' as const },
  ]
  assert.deepEqual(acts.map(workerActivityState), ['active', 'active', 'lost', 'unknown', 'inactive', 'waiting'])
})
test('shell activity requires recent watcher evidence', () => {
  assert.equal(backgroundActivityRunning({ verifiedAt: 9000 }, 10000), true)
  assert.equal(backgroundActivityRunning({ verifiedAt: null }, 10000), false)
  assert.equal(backgroundActivityRunning({ verifiedAt: 9000 }, 30000), false)
})

test('deep agent chains do not overflow the stack, queued helpers are separate', () => {
  const many = Array.from({ length: 15000 }, (_, i) => s(String(i + 1), String(i)))
  const result = descendants(many, '0')
  assert.equal(result.length, many.length)
  assert.equal(result.at(-1)?.depth, 14999)
  assert.equal(workerGroup(many[0], 'queued'), 'queued')
})
