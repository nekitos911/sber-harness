import assert from 'node:assert/strict'
import test from 'node:test'
import { resolvePanelTab, type PanelTab } from './panelTabs.ts'

test('a chat keeps Files through Git changes and the arrival of workers', () => {
  const tabs: PanelTab[] = ['overview', 'files', 'changes']
  assert.equal(resolvePanelTab('files', tabs, false), 'files')
  assert.equal(resolvePanelTab('files', tabs, true), 'files')
  assert.equal(resolvePanelTab(undefined, tabs, true), 'overview')
})

test('Changes is the fallback until a temporarily unavailable tab comes back', () => {
  assert.equal(resolvePanelTab('verdicts', ['overview', 'files', 'changes'], true), 'changes')
  assert.equal(resolvePanelTab('verdicts', ['overview', 'files', 'changes', 'verdicts'], true), 'verdicts')
  assert.equal(resolvePanelTab(undefined, ['files', 'changes'], false), 'changes')
})
