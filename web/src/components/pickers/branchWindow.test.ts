import assert from 'node:assert/strict'
import test from 'node:test'
import { branchWindow } from './branchWindow.ts'

test('branch window searches beyond the first page without rendering hidden rows', () => {
  let rendered = 0, expanded = false
  const items = Array.from({ length: 1000 }, (_, i) => ({
    key: 'l:' + i, text: i === 999 ? 'feature' : 'feature/' + i, disabled: i === 999,
    render() { rendered++; return String(i) }, onSelect() {},
  }))
  const more = () => { expanded = true }
  const first = branchWindow(items, '', 50, more)
  assert.equal(rendered, 50)
  first.at(-1)!.onSelect()
  assert.ok(expanded)
  assert.equal(branchWindow(items, '', 100, more)[99].key, items[99].key)
  assert.equal(branchWindow(items, 'FEATURE/998', 50, more)[0].key, items[998].key)
  assert.ok(branchWindow(items, 'feature', 50, more).some(row => row.key === items[999].key && row.disabled))
  assert.equal(branchWindow(items, 'absent', 50, more).length, 0)
})
