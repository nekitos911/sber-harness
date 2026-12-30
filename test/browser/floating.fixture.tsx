import React, { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Popover } from '/src/components/ui/Popover'
import { Select } from '/src/components/ui/Select'
import '/src/styles/tokens.css'
import '/src/styles/base.css'
import '/src/styles/ui.css'
import '/src/styles/motion.css'
import '/src/styles/design-review.css'

function Fixture() {
  const anchor = useRef(null)
  const [open, setOpen] = useState(false)
  const [count, setCount] = useState(3)
  // Replacement rows keep the same text but have different keys.
  const options = Array.from({ length: count }, (_, i) => ({ value: count + '-' + i, label: 'Option ' + i, hint: 'Details ' + i }))
  const select = <Select label="Options" value={options[0].value} options={options} compactHints onChange={() => {}} />
  return <div id="scroll" style={{ height: '85vh', overflow: 'auto' }}>
    <div style={{ marginLeft: 32, width: 180, height: '150vh' }}>
      <div id="spacer" style={{ height: 80 }} />
      {select}
      <button id="grow" onClick={() => setCount(60)}>More</button>
      <dialog><button ref={anchor} onClick={() => setOpen(true)}>Parent</button>
        <Popover anchor={anchor} open={open} onClose={() => setOpen(false)}>{select}</Popover>
      </dialog>
    </div>
  </div>
}

const errors = []
window.addEventListener('error', e => errors.push(e.message))
const get = selector => document.querySelector(selector)
const rect = selector => get(selector).getBoundingClientRect()
const key = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
const check = (ok, message) => { if (!ok) throw new Error(message) }
async function frames(n = 5) {
  while (n--) await new Promise(resolve => requestAnimationFrame(resolve))
}

async function run() {
  createRoot(get('#root')).render(<React.StrictMode><Fixture /></React.StrictMode>)
  await frames()
  const trigger = get('.select-trigger')
  trigger.focus()
  key('ArrowDown')
  const attached = () => {
    const gap = rect('.popover').top - trigger.getBoundingClientRect().bottom
    check(Math.abs(gap - 4) < 1, 'Expected 4px gap, got ' + gap)
  }
  await frames(1)
  attached()
  await frames()
  get('#spacer').style.height = '148px'
  await frames()
  attached()
  if (innerWidth > 600) {
    const row = rect('[data-active]')
    const tip = rect('.select-option-tip')
    check(get('.select-option-tip:popover-open') && tip.left > row.right, 'Hint is not beside the list')
    check(Math.abs(tip.top + tip.height / 2 - row.top - row.height / 2) <= 1, 'Hint detached')
  }
  get('#scroll').scrollTop = 42
  await frames()
  attached()
  get('#spacer').style.height = '75vh'
  await frames()
  get('#grow').click()
  await frames()
  const menu = rect('.popover')
  check(menu.top >= 7.9 && menu.bottom <= innerHeight - 7.9 && menu.left >= 8 && menu.right <= innerWidth - 8, 'Outside viewport')
  check(Math.abs(trigger.getBoundingClientRect().top - menu.bottom - 4) < 1, 'Did not flip on growth')
  if (innerWidth > 600) {
    check(get('.select-option-tip').style.visibility === 'visible', 'Replacement row lost its hint')
    get('.listbox').scrollTop = 160
    await frames()
    check(get('.select-option-tip').style.visibility === 'hidden', 'Offscreen row hint')
  }
  key('End')
  await frames()
  check(get('[data-active]').dataset.i === '59' && rect('[data-active]').bottom <= menu.bottom, 'End')
  key('Escape')
  await frames()
  check(document.activeElement === trigger && !get('.popover'), 'Trigger focus')

  const dialog = get('dialog')
  dialog.showModal()
  get('dialog button').click()
  await frames()
  const nested = get('dialog .select-trigger')
  nested.click()
  await frames()
  check(dialog.querySelectorAll('.popover:popover-open').length === 2, 'Nested top layer')
  dialog.style.paddingTop = '220px'
  await frames(8)
  const child = rect('dialog .popover .popover')
  check(Math.abs(child.bottom + 4 - nested.getBoundingClientRect().top) < 1 && child.top >= 7.9, 'Dialog moved')
  key('Escape')
  await frames()
  check(dialog.querySelectorAll('.popover').length === 1 && document.activeElement === nested, 'Nested Escape')
  key('Escape')
  await frames()
  check(dialog.open && !get('.popover') && document.activeElement === get('dialog button'), 'Parent Escape')
  check(!errors.length, errors.join(', '))
}
run().then(() => 'ok', e => String(e) + '\n' + e.stack).then(body => fetch('/result', { method: 'POST', body }))
