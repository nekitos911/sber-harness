const excluded = '[inert], [hidden], [aria-hidden="true" i], .chat-find, .sr-only, script, style, textarea, select'
const formatting = 'span, strong, b, em, i, u, s, del, ins, mark, code, kbd, samp, small, sub, sup, abbr, bdi, bdo, wbr'

/** Find literal matches in document order. Only inline formatting can join adjacent text nodes. */
export function findRanges(root: HTMLElement, query: string): Range[] {
  if (!query || root.closest(excluded)) return []
  // Match on the original UTF-16 string: lowercasing İ would shift every subsequent Range offset.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const ranges: Range[] = []
  const nodes: Text[] = []
  let text = ''

  function flush() {
    if (!nodes.length) return
    // Matches never overlap, so both endpoints can share a single forward cursor.
    let index = 0
    let offset = 0
    for (const match of text.matchAll(pattern)) {
      const start = match.index
      const end = start + match[0].length
      while (offset + nodes[index].length <= start) offset += nodes[index++].length
      const range = document.createRange()
      range.setStart(nodes[index], start - offset)
      while (offset + nodes[index].length < end) offset += nodes[index++].length
      range.setEnd(nodes[index], end - offset)
      ranges.push(range)
    }
    text = ''
    nodes.length = 0
  }

  function visit(el: Element) {
    if (el.matches(excluded)) { flush(); return }
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility !== 'visible' || style.contentVisibility === 'hidden') {
      flush()
      return
    }
    const inline = (style.display === 'inline' || style.display === 'contents') &&
      el.matches(formatting) && !el.matches('[data-mid], [role], [tabindex], [contenteditable]')
    if (!inline) flush()
    if (el.matches('details:not([open])')) {
      const summary = el.querySelector(':scope > summary')
      if (summary) visit(summary)
    } else {
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child instanceof Element) visit(child)
        else if (child instanceof Text && child.length) {
          nodes.push(child)
          text += child.data
        }
      }
    }
    if (!inline) flush()
  }

  visit(root)
  flush()
  return ranges
}
