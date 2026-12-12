import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatZoomKey, chatZoomWheel, defaultAppearance, maxSize, minSize, readAppearance, textSize } from './chatAppearance.ts'

const ctrl = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false }
const cmd = { ...ctrl, ctrlKey: false, metaKey: true }
const key = { ...ctrl, code: 'Equal', key: '=', isComposing: false }

test('размер текста по умолчанию 14 пикселей, сброс не меняет ширину', () => {
  const wide = readAppearance('{"size":18,"width":"wide"}')
  assert.equal(defaultAppearance.size, 14)
  assert.deepEqual({ ...wide, size: textSize(wide.size, 0) }, { size: 14, width: 'wide' })
  assert.equal(readAppearance('{"size":13,"width":"comfortable"}').size, 13)
  assert.equal(textSize(maxSize, 1), maxSize)
  assert.equal(textSize(minSize, -1), minSize)
  assert.equal(textSize(13, 1), 14)
  assert.equal(textSize(13, -1), 12)
})

test('локальные настройки сохраняют только допустимые значения', () => {
  for (const raw of [null, 'null', 'broken', '{"size":-5,"width":"toString"}', '{"size":12.5,"width":"odd"}']) {
    assert.deepEqual(readAppearance(raw), defaultAppearance)
  }
  assert.deepEqual(readAppearance('{"size":300,"width":"full"}'), { size: 14, width: 'full' })
  assert.deepEqual(readAppearance('{"size":16,"width":null}'), { size: 16, width: 'comfortable' })
})

test('Ctrl в Windows и Linux, Cmd на Mac, плюс, минус и сброс на обеих клавиатурах', () => {
  for (const mac of [false, true]) {
    const modifiers = mac ? cmd : ctrl
    for (const [code, step] of [['Equal', 1], ['NumpadAdd', 1], ['Minus', -1], ['NumpadSubtract', -1], ['Digit0', 0], ['Numpad0', 0]] as const) {
      assert.equal(chatZoomKey({ ...key, ...modifiers, key: '', code }, mac), step)
    }
    assert.equal(chatZoomKey({ ...key, ...modifiers, key: '+', shiftKey: true }, mac), 1)
    assert.equal(chatZoomKey({ ...key, ...modifiers }, !mac), null)
  }
})

test('колесо с основным модификатором меняет размер, обычная прокрутка и чужие жесты проходят дальше', () => {
  for (const mac of [true, false]) {
    const up = { ...(mac ? cmd : ctrl), deltaY: -100, cancelable: true }
    assert.equal(chatZoomWheel(up, mac), 1)
    assert.equal(chatZoomWheel({ ...up, deltaY: 1 }, mac), -1)
    assert.equal(chatZoomWheel(up, !mac), null)
    for (const change of [{ deltaY: 0 }, { ctrlKey: false, metaKey: false }, { shiftKey: true }, { altKey: true },
      { cancelable: false }, { defaultPrevented: true }]) assert.equal(chatZoomWheel({ ...up, ...change }, mac), null)
  }
})

test('соседние команды, ввод IME и уже обработанные события остаются нетронутыми', () => {
  for (const change of [{ ctrlKey: false }, { altKey: true }, { metaKey: true }, { shiftKey: true },
    { isComposing: true }, { defaultPrevented: true }, { key: 'л', code: 'KeyK' }, { key: 'f', code: 'KeyF' }]) {
    assert.equal(chatZoomKey({ ...key, ...change }, false), null)
  }
})
