import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesSettingSearch } from './settingsSearch.ts'

test('settings search matches the requested words in labels, help text and technical synonyms', () => {
  assert.ok(matchesSettingSearch('Таймаут подключения MCP', 'MCP timeout'))
  assert.ok(matchesSettingSearch('Хуки GigaCode', 'hooks'))
  assert.ok(matchesSettingSearch('Доступные профили исполнителей', 'субагенты'))
  assert.ok(matchesSettingSearch('Процедуры OpenSpec', 'opsx'))
  assert.equal(matchesSettingSearch('Папка проектов', 'MCP timeout'), false)
})

test('лимиты ресурсов находятся по названию памяти и её сокращениям', () => {
  for (const q of ['RAM', 'ОЗУ', 'оперативная память', 'бюджет памяти', 'memory']) {
    assert.ok(matchesSettingSearch('Бюджет памяти Harness', q), q)
  }
  assert.equal(matchesSettingSearch('Профиль новых чатов', 'память'), false)
})
