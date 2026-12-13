import test from 'node:test'
import assert from 'node:assert/strict'
import { materialUrl, taskMaterials, type TrackerCard } from './taskMaterials.ts'

test('вложения не дублируют ссылки и документы, недоступный адрес оставляет имя', () => {
  const url = 'https://tracker.example/files/1'
  const data = taskMaterials({
    attachments: [{ name: 'План.pdf', url }, { name: 'План.pdf', url },
      { name: 'Недоступный.xlsx', url: 'https://tracker.example/private?access_token=hidden' }, { name: 'Архив.zip' }],
    externalLinks: [{ name: 'План', url }, { name: 'Макет', url: 'https://design.example/mock' }],
    documentSources: [{ kind: 'SDD', path: url }, { kind: 'СА', path: 'docs/requirements.md' }],
  })
  assert.deepEqual(data.attachments, [{ name: 'План.pdf', href: url }, { name: 'Недоступный.xlsx', href: null }, { name: 'Архив.zip', href: null }])
  assert.deepEqual(data.docs.map(doc => doc.label), ['СА', 'Макет'])
  assert.deepEqual(taskMaterials({}).attachments, [])
  assert.deepEqual(taskMaterials({}, { attachments: [null, { name: '  ' }] } as unknown as TrackerCard).attachments, [])
})

test('СА и SDD определяются по данным трекера, обычная ссылка не становится SDD', () => {
  const url = 'https://wiki.example/page/7'
  const { docs } = taskMaterials({ externalLinks: [
    { name: 'Материалы СА', url: 'https://wiki.example/analysis' },
    { name: 'Описание', url }, { name: 'Внешние ссылки', url: 'https://wiki.example/spec' },
  ], documentSources: [{ kind: 'sdd', path: url }] })
  assert.deepEqual(docs.map(d => d.label), ['SDD', 'СА', 'Внешние ссылки'])
})

test('связи в обе стороны, недоступная карточка и локальный документ', () => {
  const { docs, related, links } = taskMaterials({ externalId: 'T-1' }, {
    related: [{ key: 'T-2', status: 'unavailable' }, { key: 'T-3', kind: 'sa', sources: [{ kind: 'sa', path: 'docs/spec.md' }] }],
    links: [{ from: 'T-2', to: 'T-1', type: 'SDD' }, { from: 'T-1', to: 'T-3', type: 'СА' },
      { from: 'T-1', to: 'T-4', type: 'decomposition' }, { from: 'T-5', to: 'T-6', type: 'СА' }],
  })
  assert.deepEqual(related.map(r => [r.label, r.key, r.unavailable]), [['SDD', 'T-2', true], ['СА', 'T-3', false]])
  assert.deepEqual(docs, [{ label: 'СА', path: 'docs/spec.md', href: null, ticket: 'T-3' }])
  assert.deepEqual(links.map(l => l.to), ['T-4'])
})

test('неполный ответ не ломает сохранённые ссылки, непроверенные адреса не становятся ссылками', () => {
  const { docs } = taskMaterials({ externalLinks: [{ url: 'https://wiki.example/safe' }] },
    { related: [null], documentSources: [null, {}, { kind: 'sdd', path: 'javascript:example.md' }], links: [null] } as unknown as TrackerCard)
  assert.equal(docs.length, 1)
  for (const bad of [null, '', 'file:///a', '//host/path', 'javascript:alert(1)', 'https://a:b@host/', 'https://host/?access_token=x', 'https://ho\nst/']) {
    assert.equal(materialUrl(bad), null)
  }
})
