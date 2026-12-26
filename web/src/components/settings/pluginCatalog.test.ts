import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pluginCatalog, pluginSource } from './pluginCatalog.ts'

test('plugin catalogue links reported hooks and visible skills without guessing from a name', () => {
  const skill = { file: 'C:\\mock\\.gigacode\\extensions\\lint\\skills\\run\\SKILL.md' }
  const nested = { file: '/mock/.gigacode/extensions/lint/skills/group/run/SKILL.md' }
  const hook = { extension: 'lint' }
  assert.equal(pluginSource({ file: '/mock/.agents/skills/lint/run/SKILL.md' }), undefined)
  assert.deepEqual(pluginCatalog<{ file?: string; extension?: string }>([skill, nested], [hook]),
    [{ name: 'lint', skills: [skill, nested], hooks: [hook] }])
  assert.deepEqual(pluginCatalog([], []), [])
})
