import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BackgroundShell } from '../types'
import { commandOutput, pendingShellSummary, shellNotices, shellObservation } from './backgroundProgress.ts'
import { BACKGROUND_CONFIRM_MS } from './overview.ts'

const now = 1000000

test('a provider completion does not certify every command in a chain', () => {
  const command = 'cd /d C:\\work\\sample && mvn.cmd -B clean verify -l C:\\temp\\verify.log && echo EXIT=0 || echo EXIT=%errorlevel%'
  const rows = shellNotices('Background shell "' + command + '" completed. Background shell "check | filter" completed. Background shell "check && report" completed. Background shell "check | filter" failed.')
  assert.deepEqual(rows?.map(row => row.status), ['unknown', 'unknown', 'completed', 'failed'])
  assert.equal(rows?.[0].command, command)
})

test('joined shell notices keep quoted commands, individual outcomes and the final reply', () => {
  const command = '"C:\\Program Files\\build.cmd" clean verify'
  const first = 'Background shell "' + command + '" failed.Первая проверка завершилась ошибкой.'
  const last = 'Background shell "check --all" completed.Тесты прошли.\n\n**Готово**'
  assert.deepEqual(shellNotices(first + first + last), [
    { command, status: 'failed', text: 'Первая проверка завершилась ошибкой.' },
    { command, status: 'failed', text: 'Первая проверка завершилась ошибкой.' },
    { command: 'check --all', status: 'completed', text: 'Тесты прошли.\n\n**Готово**' },
  ])
  assert.deepEqual(shellNotices('Background shell "test" failed.'), [{ command: 'test', status: 'failed', text: '' }])
  for (const plain of ['Обсудим ' + last, '    ' + first, '~~~\n' + last + '\n~~~',
    'Background shell started.', 'Background shell "a" cancell', 'Background shell "a" failed\nno dot']) {
    assert.equal(shellNotices(plain), null)
  }
})
const shell: BackgroundShell = {
  id: 'bg', command: 'build', outputFile: null, statusFile: 'test.status',
  state: 'running', tail: '', verifiedAt: now - 1000, startedAt: now - 180000,
}

test('a verification gap, disconnection and a missing process are pending, not a final outcome', () => {
  const stale = now - BACKGROUND_CONFIRM_MS
  for (const verifiedAt of [undefined, null, stale, now + 3000]) {
    const pending = { ...shell, verifiedAt, canStop: true, tail: 'BUILD SUCCESS' }
    assert.equal(shellObservation(pending, true, now)?.label, 'Уточняем статус')
    assert.equal(shellObservation(pending, true, now)?.live, false)
    assert.doesNotMatch(commandOutput(pending, true, now).check, /активен|подтверждён|итог неизвестен/i)
  }
  assert.equal(shellObservation(shell, false, now)?.label, 'Нет связи')
  assert.equal(shellObservation({ ...shell, goneAt: now }, true, now)?.label, 'Ждём итог')
  assert.equal(shellObservation({ ...shell, verifiedAt: stale + 1 }, true, now)?.live, true)
  for (const state of ['lost', 'completed', 'failed', 'cancelled']) {
    assert.equal(shellObservation({ ...shell, state }, true, now), null)
  }
})

test('a mixed group keeps waiting commands apart from confirmed activity and unknown outcomes', () => {
  const gone = { ...shell, goneAt: now }
  const rows = [shell, gone, { ...shell, state: 'lost' }]
  assert.deepEqual(pendingShellSummary(rows, true, now), { verified: 1, waiting: 1, waitingLabel: 'Ждём итог' })
  assert.deepEqual(pendingShellSummary(rows, true, now + BACKGROUND_CONFIRM_MS),
    { verified: 0, waiting: 2, waitingLabel: 'Уточняем статус' })
  assert.deepEqual(pendingShellSummary(rows, false, now), { verified: 0, waiting: 2, waitingLabel: 'Нет связи' })
})

test('a live process and an empty log are independent observations', () => {
  const live = commandOutput(shell, true, now)
  assert.match(live.check, /подтверждён/)
  const observed = commandOutput({ ...shell, canStop: false }, true, now)
  assert.match(observed.check, /Процесс активен/)
  assert.doesNotMatch(observed.check, /подтверждён/)
  assert.match(live.note, /Вывода пока нет/)
  assert.equal(live.lines, '')
  const redirected = commandOutput({ ...shell, command: 'mvn -o clean verify > .mvn-verify.log 2>&1' }, true, now)
  assert.equal(redirected.note, 'Вывод перенаправлен в .mvn-verify.log')
  assert.equal(redirected.count, '')
  assert.equal(commandOutput({ ...shell, command: 'mvn.cmd -o clean verify -l run.log' }, true, now).note,
    'Вывод перенаправлен в run.log')
  assert.equal(commandOutput({ ...shell, command: 'another -l run.log' }, true, now).note, 'Вывода пока нет')
  const setup = 'set "JAVA_HOME=C:\\Program Files\\Example JDK" && set "MAVEN_OPTS=-Dfile.encoding=UTF-8" && '
  const run = 'mvn.cmd -B clean verify -am > "C:\\profile\\run-utf8.log" 2>&1'
  assert.equal(commandOutput({ ...shell, command: setup + run }, true, now).note, 'Вывод перенаправлен в run-utf8.log')
  assert.equal(commandOutput({ ...shell, command: setup + 'echo text && ' + run }, true, now).note, live.note)
  assert.equal(commandOutput({ ...shell, command: '"C:\\Program Files\\Maven\\bin\\mvn.cmd" verify -l "C:\\runs\\chat\\sent\\result.log"' }, true, now).note,
    'Вывод перенаправлен в result.log')
  assert.equal(commandOutput({ ...shell, command: 'node build.js > "quality run.log" 2>&1' }, true, now).note,
    'Вывод перенаправлен в quality run.log')
  assert.equal(commandOutput({ ...shell, command: 'node build.js > hidden.log && echo done' }, true, now).note, live.note)
  assert.match(commandOutput(shell, false, now).check, /Нет связи/)
  assert.match(commandOutput(shell, true, now + 60000).check, /не подтверждено/)
})

test('show last output, age and exact or partial test counts without asserting completion', () => {
  const row = { ...shell, buildProgress: { updatedAt: now - 62000, lines: ['Running ItemTest', 'Tests run: 18'], reports: 1,
    partial: false, tests: 18, failed: 1, errors: 0, skipped: 2 } }
  const progress = commandOutput(row, true, now)
  assert.equal(progress.lines, 'Running ItemTest\nTests run: 18')
  assert.match(progress.note, /1 мин/)
  assert.match(progress.count, /18 тестов/)
  assert.match(progress.count, /1 падение/)
  assert.doesNotMatch(progress.count, /прошл|успеш/i)
  assert.match(commandOutput({ ...row, buildProgress: { ...row.buildProgress, partial: true } }, true, now).count, /фрагмент/i)
  const plain = commandOutput({ ...shell, tail: 'first\nsecond', outputAt: now - 10000 }, true, now)
  assert.equal(plain.lines, 'first\nsecond')
  assert.match(plain.note, /10 с/)
  assert.doesNotMatch(commandOutput({ ...row, state: 'completed', endedAt: now }, true, now).check, /подтверждён/)
})
