// Run: node --test web/src/lib/models.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogModel, compactModelName, modelChoices, modelWindowLabel, pickerModels, pickerSelection, singleTeamCandidate, teamModelHint } from './models.ts'

test('при свежем каталоге в меню попадают только доступные ID, история и ручной ввод не обходят фильтр', () => {
  const catalog = pickerModels([{ id: 'Active-1214-262k', available: true }, { id: 'Gone-1017', available: false }], [
    { id: 'Active-1214', label: 'Текущая' }, 'SettingsOnly',
  ])
  const choices = modelChoices(catalog, ['gone-1017-262K', 'History', 'active-1214'])
  assert.deepEqual(choices.models.map(m => m.label), ['Текущая'])
  assert.deepEqual(choices.history, [])
  assert.equal(choices.unavailable('ACTIVE-1214'), false)
  for (const id of ['Gone-1017', 'gone-1017-262k', 'History', 'SettingsOnly', 'Unlisted']) {
    assert.equal(choices.unavailable(id), true)
    assert.equal(choices.canEnter(id), false)
  }
  assert.equal(catalogModel('Gone-1017', catalog)?.available, false)
})

test('при неизвестной доступности остаются настройки, история без повторов и ручной ввод', () => {
  const choices = modelChoices(pickerModels([{ id: 'Legacy', available: null }, { id: 'Gone', available: false }], ['Local']),
    ['Legacy-262K', 'Gone-262k', 'LOCAL', 'History', 'history', 'History-262k'])
  assert.deepEqual(choices.models.map(m => m.id), ['Legacy', 'Local'])
  assert.deepEqual(choices.history.map(m => m.id), ['History'])
  assert.equal(choices.canEnter('Custom'), true)
  assert.equal(choices.canEnter('Legacy-262k'), true)
  assert.equal(choices.unavailable('Custom'), false)
  assert.equal(choices.canEnter('Gone'), false)
  assert.equal(choices.canEnter('Gone-262k'), false)
  assert.equal(choices.canEnter('HISTORY'), false)
  assert.equal(modelChoices([]).canEnter('Manual'), true)
})

test('исчезновение из каталога не подменяет сделанный выбор или модель работающего хода', () => {
  const catalog = [{ id: 'New', available: true }, { id: 'Old', available: false, label: 'Прежняя' }]
  const idle = pickerSelection(catalog, 'New', 'Old', null, { running: false, confirmed: false })
  assert.equal(idle.id, 'Old')
  assert.equal(idle.entry?.label, 'Прежняя')
  const active = pickerSelection(catalog, 'Old', 'New', null, { running: true, confirmed: true, requested: 'Old' })
  assert.equal(active.id, 'New')
  assert.match(active.hint, /Сейчас работает Old/)
  assert.deepEqual(modelChoices(catalog).models, [catalog[0]])
})

test('окно в меню различает округление, источник, прежний замер и отсутствие данных', () => {
  const nominal = modelWindowLabel({ id: 'GigaCode', contextWindow: { limit: 262144, precision: 'exact', source: 'acp' } })
  assert.match(nominal.label, /^262\s144$/)
  assert.match(nominal.details, /262\s144 токенов.*номинал CLI по ACP/)
  const exact = modelWindowLabel({ id: 'Known', contextWindow: { limit: 262144, precision: 'exact', source: 'context-command', detail: true } })
  assert.equal(exact.label, '≈262K')
  assert.match(exact.details, /262\s144 токенов.*\/context detail/)
  assert.doesNotMatch(exact.details, /≈/)
  const approx = modelWindowLabel({ id: 'Estimated', contextWindow: { limit: 262000, precision: 'approximate', source: 'catalogue-label', stale: true } })
  assert.equal(approx.label, '≈262K')
  assert.match(approx.details, /≈262\s000.*названия.*устарел/)
  assert.equal(modelWindowLabel({ id: 'Round', contextWindow: { limit: 200000, precision: 'exact', source: 'catalogue' } }).label, '200K')
  assert.match(modelWindowLabel({ id: 'Local', contextWindow: { limit: 128000, precision: 'exact', source: 'configured' } }).details, /настроек модели/)
  assert.match(modelWindowLabel({ id: 'Global', contextWindow: { limit: 128000, precision: 'approximate', source: 'global-fallback' } }).details, /общих настроек/)
  assert.match(modelWindowLabel({ id: 'Old', context: '128k' }).details, /источник неизвестен/)
  assert.equal(modelWindowLabel({ id: 'Unmeasured' }).label, 'Нет данных')
})

test('модель чата не подменяет разрешённые модели исполнителей', () => {
  const catalog = [{ id: 'Active', available: true }, { id: 'Gone', available: false }]
  const empty = { launcher: 'gigacode', model: 'Active', modelGrades: {}, allowedGrades: [] }
  assert.match(teamModelHint(empty, catalog)!, /Выберите модель/)
  assert.equal(singleTeamCandidate(empty, catalog)?.id, 'Active')
  assert.equal(singleTeamCandidate(empty, [{ id: 'Active' }]), null)
  assert.equal(singleTeamCandidate(empty, [...catalog, { id: 'Second', available: true }]), null)
  assert.equal(singleTeamCandidate({ ...empty, modelGradeFallbacks: { review: ['Gone'] } }, catalog), null)
  assert.equal(singleTeamCandidate({ ...empty, launcher: 'mock' }, catalog), null)
  assert.equal(singleTeamCandidate({ ...empty, allowedGrades: ['fast'] }, catalog), null)
  const grades = { ...empty, modelGrades: { strong: 'Active', fast: 'Gone' } }
  assert.equal(singleTeamCandidate(grades, catalog), null)
  assert.match(teamModelHint(grades, catalog)!, /Разрешите/)
  assert.match(teamModelHint({ ...grades, allowedGrades: ['fast'] }, catalog)!, /недоступн/)
  assert.equal(teamModelHint({ ...grades, allowedGrades: ['strong'] }, catalog), null)
  assert.equal(teamModelHint({ ...grades, allowedGrades: ['fast'], modelGradeFallbacks: { fast: ['Active'] } }, catalog), null)
  assert.equal(teamModelHint({ ...empty, allowedGrades: ['fast'], modelGradeFallbacks: { fast: ['Active'] } }, []), null)
  assert.equal(teamModelHint({ ...empty, launcher: 'mock' }, catalog), null)
})

test('загрузка относится к показанной модели, неизвестный ID не наследует индикатор другой модели', () => {
  const load = { level: 'low' as const, source: 'catalogue', at: 100, expiresAt: 200 }
  const models = [{ id: 'Main', load }, { id: 'Other', load: { ...load, level: 'high' as const } }]
  assert.equal(pickerSelection(models, null, null, 'Main').entry?.load, load)
  assert.equal(pickerSelection(models, 'Other', 'Main', 'Main').entry?.load?.level, 'high')
  assert.equal(pickerSelection(models, null, 'Manual', 'Main').entry, undefined)
  assert.equal(pickerSelection(models, 'Unknown', 'Main', 'Main').entry, undefined)
  assert.equal(pickerSelection(models, null, null, null).entry, undefined)
})

test('выбор виден до запуска и отличается от предыдущей или работающей модели', () => {
  const models = [{ id: 'Main-1214' }, { id: 'Reserve' }]
  const idle = { running: false, confirmed: false }
  const active = { running: true, confirmed: true, requested: 'Reserve' }
  const next = pickerSelection(models, 'Reserve', 'Main-1214', null, idle)
  assert.equal(next.id, 'Main-1214')
  assert.equal(next.entry, models[0])
  assert.match(next.hint, /Предыдущий ход.*Reserve/)
  assert.equal(pickerSelection(models, 'Reserve', null, 'Main-1214', idle).id, 'Main-1214')
  const during = pickerSelection(models, 'Reserve', 'Main-1214', null, active)
  assert.equal(during.id, 'Main-1214')
  assert.match(during.hint, /Сейчас.*Reserve/)
  assert.ok(during.next)
  const fallback = pickerSelection(models, 'Reserve', 'Main-1214', null, { ...active, requested: 'Main-1214' })
  assert.equal(fallback.id, 'Reserve')
  assert.match(fallback.hint, /Запрошена.*Main-1214/)
  assert.equal(pickerSelection(models, 'Reserve', 'Main-1214', null, { ...active, confirmed: false }).id, 'Main-1214')
  assert.equal(pickerSelection(models, 'Reserve', 'Main-1214', null, { ...active, requested: 'Main-1214', saving: true }).id, 'Main-1214')
  assert.equal(pickerSelection(models, 'Main-1214', 'Main-1214-262k', null, active).next, false)
})

test('снимок настроек не переносит доступность или загрузку исчезнувших моделей в новый каталог', () => {
  const load = { level: 'low' as const, source: 'catalogue', at: 100, expiresAt: 200 }
  const models = pickerModels([{ id: 'Live', load, available: true }], [
    { id: 'Old', label: 'Ручная', available: true, load }, 'OLD',
    { id: 'Live', available: false, label: 'Текущая', load: null },
  ])
  assert.deepEqual(models, [{ id: 'Live', label: 'Текущая', load, available: true }, { id: 'Old', label: 'Ручная' }])
})

test('compact model captions preserve ambiguous provider versions', () => {
  const id = 'Example-V2-Flash-1017-262k'
  assert.equal(compactModelName(id, [{ id }]), 'Example V2 Flash')
  assert.equal(compactModelName(id, [{ id }, { id: 'Example-V2-Flash-1018' }]), id)
})

test('every catalogue model is listed; unavailable last; settings labels win', () => {
  const state = [
    { id: 'qwen', available: null }, { id: 'deepseek', available: false }, { id: 'glm', available: true }, 'gigachat', { id: 'old', available: false },
  ] as never
  const settings = [{ id: 'glm', label: 'GLM 5.3' }, 'custom-only'] as never
  assert.deepEqual(pickerModels(state, settings).map((m) => m.id), ['qwen', 'glm', 'gigachat', 'custom-only', 'deepseek', 'old'])
  assert.equal(pickerModels(state, settings).find((m) => m.id === 'glm')?.label, 'GLM 5.3')
})

test('an empty or partial settings list never hides the catalogue', () => {
  assert.equal(pickerModels([{ id: 'a' }, { id: 'b' }, { id: 'c' }] as never, []).length, 3)
  assert.equal(pickerModels([{ id: 'a' }, { id: 'b' }] as never, [{ id: 'b', label: 'B' }] as never).length, 2)
  assert.deepEqual(pickerModels(undefined, ['x']).map((m) => m.id), ['x'])
})

test('a configured context suffix names a unique wire ID without inventing a context for its successor', () => {
  const models = pickerModels([{ id: 'Qwen3.8-Flash-Next', available: true }, { id: 'Qwen4-35B', available: true }],
    [{ id: 'Qwen3.8-Flash-Next-262k', label: 'Qwen 3.8' }])
  assert.equal(models.length, 2)
  assert.equal(catalogModel('Qwen3.8-Flash-Next-262k', models)?.id, 'Qwen3.8-Flash-Next')
  assert.equal(models[0].label, 'Qwen 3.8')
  assert.equal(models[1].context, undefined)
  assert.equal(catalogModel('Qwen3.6-35B-262k', models), undefined)
})

test('two context variants remain distinct and a bare ambiguous ID has no implicit match', () => {
  const models = [{ id: 'Model-128k', available: true }, { id: 'Model-262k', available: true }]
  assert.equal(catalogModel('Model', models), undefined)
  assert.equal(catalogModel('Model-262k', models)?.id, 'Model-262k')
  assert.equal(catalogModel('Model-1m', models), undefined)
  assert.equal(catalogModel('Model-128k', [models[1]]), undefined)
})
