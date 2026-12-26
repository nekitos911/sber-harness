import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import config from '../vite.config.js'
import { bump } from '../scripts/version.js'

test('the HTML stamp identifies the production and staging assets and is absent in dev', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''))
  const stamp = mode => config({ mode }).plugins.find(plugin => plugin.name === 'harness-version')
  for (const [mode, version] of [['production', bump(pkg.version)], ['staging', pkg.version], ['desktop', pkg.version]]) {
    assert.deepEqual(stamp(mode).transformIndexHtml(), [
      { tag: 'meta', attrs: { name: 'harness-ui-version', content: version }, injectTo: 'head' },
    ])
  }
  assert.equal(stamp('development').apply, 'build')
  assert.equal(stamp('development').transformIndexHtml(), undefined)
})
