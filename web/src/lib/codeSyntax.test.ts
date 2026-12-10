import { test } from 'node:test'
import assert from 'node:assert/strict'
import { codeSegments } from './codeSyntax.ts'

test('known languages highlight fenced code without changing its text', () => {
  const text = 'const value: string = "<x>&";\n'
  const segments = codeSegments(text, 'TypeScript')
  assert.equal(segments.map(({ from, to }) => text.slice(from, to)).join(''), text)
  assert.ok(segments.some(({ from, to, className }) => text.slice(from, to) === 'const' && className === 'syn-keyword'))
  assert.ok(segments.some(({ from, to, className }) => text.slice(from, to) === '"<x>&"' && className === 'syn-string'))
})

test('unknown fenced languages preserve plain text', () => {
  const text = '<literal> & text\n'
  assert.deepEqual(codeSegments(text, 'unknown_example'), [{ from: 0, to: text.length }])
})
