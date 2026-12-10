import test from 'node:test'
import assert from 'node:assert/strict'
import { gitSuggestion, settingsSections, stateAgents } from './apiShapes.ts'

test('a registered agent without an advertised approval-mode list can open Home', () => {
  const [agent] = stateAgents([null, { id: 'mock', enabled: true }])
  assert.equal(agent.label, 'mock')
  assert.equal(agent.approvalModes.length, 0)
  assert.deepEqual(agent.models, [])
  assert.deepEqual(stateAgents([{ id: 'agent', approvalModes: ['plan'], enabled: false }])[0].approvalModes, ['plan'])
})

test('a partial settings response still supports the new-task form', () => {
  const partial = { defaultAgent: 'gigacode', agents: { gigacode: { model: 'configured' } } }
  assert.deepEqual(settingsSections(partial), {
    ...partial, git: {}, tasks: { refreshSec: 0 },
    agents: { gigacode: { model: 'configured', approvalMode: null, approvalModes: [], modelGrades: {}, allowedGrades: [], taskPromptTemplate: null } },
  })
  assert.deepEqual(settingsSections({ ...partial, git: { defaultBase: 'release' } }).git, { defaultBase: 'release' })
})

test('changes and PR forms accept a suggestion without commit or PR defaults', () => {
  const empty = gitSuggestion({})
  assert.deepEqual(empty.commit, { title: '', body: '' })
  assert.deepEqual(empty.pr, { title: '', body: '', base: '' })
  const full = { ...empty, base: 'main', pr: { title: 'Review', body: 'Details', base: 'stable' } }
  assert.deepEqual(gitSuggestion(full), full)
  assert.equal(gitSuggestion({ base: 'stable' }).pr.base, 'stable')
})
