import test from 'node:test'
import assert from 'node:assert/strict'
import { commandPreview } from './commandPreview.ts'

const warning = 'Tool output was too large and has been truncated.\r\nThe full output has been saved to:\r\nC:\\temp\\test.output\r\nTruncated part of the output:\r\n'
test('a provider cutoff shows the compiler diagnostics, not the echoed invocation', () => {
  const text = warning + 'Command: mvn compile\r\nDirectory: demo\r\nOutput: [INFO] start\r\n' +
    '[INFO] compiling\r\n'.repeat(90) + '[ERROR] Example.java:[22,1] cannot find symbol\r\n[ERROR] Failed to execute goal'
  const view = commandPreview(text, true)
  assert.ok(view?.includes('Example.java:[22,1]'))
  assert.doesNotMatch(view!, /C:\\temp|Command:|Directory:|mvn compile/)
})
test('a cutoff without a cause never invents success or a diagnosis', () => {
  assert.match(commandPreview(warning + 'Command: mvn compile', true)!, /нет подробностей/)
  assert.match(commandPreview(warning + 'Output: done', false)!, /done/)
  assert.equal(commandPreview('ordinary output\n' + warning, true), null)
  assert.equal(commandPreview('Tool output was too large', false), null)
})
