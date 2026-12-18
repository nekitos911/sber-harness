import { parseDiff } from './unified-diff.js'

export const EDIT_TOOL = /^(edit|replace|write_file|writefile|write|multiedit|notebookedit|apply_patch|create_file|str_replace\w*)$/i

export function confirmedEditor(tool) {
  return tool?.status === 'ok' && !tool.unconfirmed && !tool.exitCode && !tool.stillRunning &&
    !tool.execution && !tool.mcpIdentityConflict && EDIT_TOOL.test(tool.name)
}

export const obj = (v) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {})
export const pathOf = (input) => {
  const o = obj(input)
  const p = o.absolute_path ?? o.file_path ?? o.path ?? o.notebook_path
  return typeof p === 'string' ? p : null
}

export function safeToolText(text) {
  return text
    .replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/gi, '[скрытый закрытый ключ]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+=_./-]+/gi, '$1 [скрыто]')
    .replace(/(https?:\/\/)[^\s/@][^\s/@:]*:[^\s/@]+@/gi, '$1[скрыто]@')
    // Test each whole key once, even if it contains many sensitive words but no assignment.
    .replace(/((?<![\w-])(?=[\w-]*(?:password|passwd|passphrase|token|secret|credential|authorization|cookie|api[-_]?key|private[-_]?key|session[-_]?key))[\w-]+["']?\s*[:=]\s*|--(?:password|passwd|passphrase|token|secret|api[-_]?key)\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;&}]+)/gi, '$1[скрыто]')
}

const MAX_TEXT = 512 * 1024
const MAX_LINES = 20_000
const MAX_PREVIEW = 1500
const MAX_COLUMN = 2048
const CONTEXT = 2
const gap = () => ({ kind: 'hunk', text: '…', old: null, new: null })

// ACP sends complete before/after snapshots with a sign on *every* line, including the
// empty split after a final newline. This is not a unified diff and has no @@ header.
function snapshot(output, path) {
  const [left, right, ...rows] = output.split('\n', MAX_LINES + 3)
  if (!left.startsWith('--- ') || !right?.startsWith('+++ ') || rows.length > MAX_LINES) return
  const file = left.slice(4)
  if (!file || right.slice(4) !== file || (path && !sameFile(file, path))) return
  const before = [], after = []
  for (const row of rows) {
    if (row.startsWith('-') && !after.length) before.push(row.slice(1))
    else if (row.startsWith('+')) {
      // Deletion followed by another file's headers is ambiguous without @@.
      if (!after.length && before.at(-1)?.startsWith('-- ') && row.startsWith('+++ ')) return
      after.push(row.slice(1))
    }
    else return
  }
  return { file: path || file, before: before.join('\n'), after: after.join('\n'), created: !before.length }
}

function sameFile(one, two) {
  const clean = (s) => s.replaceAll('\\', '/').replace(/^\.\//, '')
  const a = clean(one), b = clean(two)
  if (a === b) return true
  const absolute = (s) => /^(?:[a-z]:)?\//i.test(s)
  const windows = /^[a-z]:\//i.test(a) || /^[a-z]:\//i.test(b)
  if (absolute(a) === absolute(b)) return windows && a.toLowerCase() === b.toLowerCase()
  const [full, relative] = absolute(a) ? [a, b] : [b, a]
  return !relative.split('/').includes('..') && (windows ? full.toLowerCase().endsWith('/' + relative.toLowerCase())
    : full.endsWith('/' + relative))
}

function rowsOf(text) {
  if (!text) return []
  const rows = text.replaceAll('\r\n', '\n').split('\n', MAX_LINES + 2)
  if (rows.at(-1) === '') rows.pop()
  return rows
}


// Bounded Myers search. Keep only the matching runs so unrelated changes separated by
// thousands of unchanged lines don't turn into one giant replacement.
function matches(a, b) {
  let endA = a.length, endB = b.length
  let prefix = 0
  while (prefix < endA && prefix < endB && a[prefix] === b[prefix]) prefix++
  while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const last = { a: endA, b: endB, count: a.length - endA }
  const start = { a: 0, b: 0, count: prefix }
  if (prefix === endA || prefix === endB) return [start, last]
  const frontier = new Map()
  frontier.set(1, { x: prefix, run: start })
  let budget = 500_000
  for (let d = 0; d <= 160; d++) {
    for (let k = -d; k <= d; k += 2) {
      const left = frontier.get(k - 1), down = frontier.get(k + 1)
      const insert = k === -d || (k !== d && left.x < down.x)
      const prev = insert ? down : left
      const x = prev.x + (insert ? 0 : 1), y = x - k
      let n = 0
      while (x + n < endA && y + n < endB && a[x + n] === b[y + n]) {
        if (--budget < 0) return null
        n++
      }
      const run = n ? { a: x, b: y, count: n, previous: prev.run } : prev.run
      if (x + n === endA && y + n === endB) {
        const result = [last]
        for (let r = run; r; r = r.previous) result.push(r)
        return result.reverse()
      }
      frontier.set(k, { x: x + n, run })
    }
  }
  // With no shared lines, even a large rewrite is unambiguous. Otherwise retain the raw output.
  const remaining = new Set(a.slice(prefix, endA))
  return b.slice(prefix, endB).some(line => remaining.has(line)) ? null : [start, last]
}

function compare(before, after, whole, preview) {
  if (before.length + after.length > MAX_TEXT || before.includes('\0') || after.includes('\0')) return null
  const a = rowsOf(before), b = rowsOf(after)
  if (a.length + b.length > MAX_LINES) return null
  const runs = matches(a, b)
  if (!runs) return null
  const common = runs.reduce((n, run) => n + run.count, 0)
  const lines = []
  const result = { added: b.length - common, removed: a.length - common, size: a.length + b.length - common, lines }
  // Counting a large edit for the collapsed summary must not allocate a
  // DiffLine for every unchanged row or retain either unmasked text.
  if (!preview) return result
  let i = 0, j = 0
  for (const run of runs) {
    for (; i < run.a; i++) lines.push({ kind: 'del', text: a[i], old: whole ? i + 1 : null, new: null })
    for (; j < run.b; j++) lines.push({ kind: 'add', text: b[j], old: null, new: whole ? j + 1 : null })
    for (let n = 0; n < run.count; n++, i++, j++) {
      lines.push({ kind: 'ctx', text: a[i], old: whole ? i + 1 : null, new: whole ? j + 1 : null })
    }
  }
  return result
}

// Mask each complete side before omitting context. A private key can start outside the preview.
function mask(lines) {
  const replacements = new Map()
  for (const skip of ['add', 'del']) {
    const rows = lines.filter(l => l.kind !== skip && l.kind !== 'hunk' && l.kind !== 'note')
    const plain = rows.map(l => l.text).join('\n')
    const masked = plain.replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/gi,
      block => block.replace(/[^\n]+/g, '[скрытый закрытый ключ]'))
    // Keep quotes, separators and trailing options on hidden rows: a credential
    // can continue on the next line. Bound the redactor's work on huge identifiers
    // and conservatively treat them as sensitive keys. Never show these substitutes.
    const preview = masked.split('\n').map(row => row.length > MAX_COLUMN
      ? row.replace(/[\w-]{128,}/g, word => 'secret' + word.slice(-24)) : row).join('\n')
    // Avoid the expensive assignment matcher on unbroken data without even a
    // separator, option prefix, URL or authorization scheme.
    const safe = /[:=]|--|\b(?:Bearer|Basic)\s/i.test(preview) ? safeToolText(preview) : preview
    if (safe === plain) continue
    const values = safe.split('\n')
    rows.forEach((row, i) => {
      if (rows.length !== values.length) replacements.set(row, '[скрыто]')
      else if (values[i] !== row.text) replacements.set(row, values[i])
    })
  }
  for (const line of lines) {
    if (line.text.length > MAX_COLUMN) line.text = '[длинная строка скрыта]'
    else if (line.kind === 'hunk' || line.kind === 'note') line.text = safeToolText(line.text)
    else line.text = replacements.get(line) ?? line.text
  }
}

function compact(lines) {
  const out = []
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind !== 'ctx') { out.push(lines[i++]); continue }
    const start = i
    while (i < lines.length && lines[i].kind === 'ctx') i++
    const left = start && lines[start - 1].kind !== 'hunk' ? Math.min(start + CONTEXT, i) : start
    const right = i < lines.length && lines[i].kind !== 'hunk' ? Math.max(left, i - CONTEXT) : i
    for (let j = start; j < left; j++) out.push(lines[j])
    if (left > start && right > left && right < i) out.push(gap())
    for (let j = right; j < i; j++) out.push(lines[j])
  }
  return out
}

// parseDiff is intentionally permissive. Hide output only if it accounts for every line,
// including hunk lengths, and the two headers identify the same edit.
function unified(output, path) {
  const raw = output.split('\n', MAX_LINES + 1)
  if (raw.length > MAX_LINES) return
  const first = raw.findIndex(line => line.startsWith('@@ -'))
  if (first < 0) return
  const bare = first === 0 && path
  const files = parseDiff(bare ? '--- ' + path + '\n+++ ' + path + '\n' + output : output)
  if (files.length !== 1) return
  const [f] = files
  if (f.status === 'binary' || !f.path || path && !sameFile(path, f.path)) return
  const header = raw.slice(0, first)
  const left = header.at(-2), right = header.at(-1)
  const onlyPatch = !!bare || !!(left?.startsWith('--- ') && right?.startsWith('+++ ') &&
    (left === '--- /dev/null' || sameFile(left.slice(4).replace(/^a\//, ''), f.path)) &&
    (right === '+++ /dev/null' || sameFile(right.slice(4).replace(/^b\//, ''), f.path)) &&
    header.slice(0, -2).every(s => s === `diff --git a/${f.path} b/${f.path}` || /^index [0-9a-f]+\.\.[0-9a-f]+( \d+)?$/.test(s)))
  let old = 0, next = 0
  for (const [i, line] of f.lines.entries()) {
    const source = raw[first + i]
    if (line.kind === 'hunk') {
      if (old || next || source !== line.text) return
      const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(source)
      if (!h) return
      old = Number(h[2] ?? 1)
      next = Number(h[4] ?? 1)
      if (!Number.isSafeInteger(+h[1] + old) || !Number.isSafeInteger(+h[3] + next) ||
          old && !+h[1] || next && !+h[3]) return
    } else if (line.kind === 'note') {
      if (source !== '\\ No newline at end of file') return
    } else {
      const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
      if (source !== prefix + line.text) return
      if (line.kind !== 'add' && --old < 0) return
      if (line.kind !== 'del' && --next < 0) return
    }
  }
  if (old || next) return
  return { file: path || f.path, created: left === '--- /dev/null' || f.status === 'added', change: f,
    replacesOutput: onlyPatch && first + f.lines.length === raw.length }
}

function fromInput(input, file, preview, createsFile) {
  const edits = Array.isArray(input.edits) ? input.edits : [input]
  if (!edits.length || edits.length > 200) return
  const lines = []
  let length = 0, size = 0, added = 0, removed = 0
  for (const edit of edits) {
    const { old_string, new_string } = obj(edit)
    if (typeof old_string !== 'string' || typeof new_string !== 'string') {
      if (edit !== input || !createsFile || typeof input.content !== 'string') return
      return { file, created: true, change: compare('', input.content, true, preview) }
    }
    length += old_string.length + new_string.length
    if (length > MAX_TEXT) return
    const block = compare(old_string, new_string, false, preview)
    if (!block || size + block.size > MAX_LINES) return
    size += block.size + (size ? 1 : 0)
    added += block.added
    removed += block.removed
    if (preview) {
      if (lines.length) lines.push(gap())
      for (const line of block.lines) lines.push(line)
    }
  }
  return { file, created: false, change: { lines, added, removed } }
}

function compute(tool, preview) {
  const path = pathOf(tool.input)
  const output = tool.status === 'ok' && !tool.outputTruncated && tool.output && tool.output.length <= MAX_TEXT &&
    !tool.output.includes('\0') ? tool.output.replaceAll('\r\n', '\n').replace(/\n$/, '') : ''
  const pair = output && snapshot(output, path)
  const patch = pair ? { file: pair.file, created: pair.created, change: compare(pair.before, pair.after, true, preview), replacesOutput: true }
    : output ? unified(output, path) : null
  const edit = patch?.change ? patch : path && fromInput(obj(tool.input), path, preview, /^create_file$/i.test(tool.name))
  if (!edit || !edit.change || !edit.file || edit.file.length > MAX_COLUMN || /[\r\n\0]/.test(edit.file)) return null
  const { added, removed } = edit.change
  if (!added && !removed) return null
  const summary = { file: safeToolText(edit.file), created: edit.created, added, removed }
  if (!preview) return summary
  const lines = compact(edit.change.lines)
  const clipped = lines.length > MAX_PREVIEW || lines.some(line => line.text.length > MAX_COLUMN)
  mask(edit.change.lines)
  if (clipped) {
    lines.length = Math.min(lines.length, MAX_PREVIEW)
    lines.push({ kind: 'note', text: 'Показана часть изменений', old: null, new: null })
  }
  return { ...summary, lines,
    replacesOutput: !clipped && edit === patch && patch.replacesOutput }
}

// Messages are replaced on updates. Never share results by tool ID across sessions.
const cache = new WeakMap()

function cachedEdit(tool) {
  const { id, name, input, output, outputTruncated } = tool
  if (!confirmedEditor(tool)) {
    cache.delete(tool)
    return null
  }
  const hit = cache.get(tool)
  if (hit && hit.id === id && hit.name === name && hit.input === input && hit.output === output &&
      hit.outputTruncated === outputTruncated) return hit
  const entry = { id, name, input, output, outputTruncated }
  cache.set(tool, entry)
  return entry
}

// Keep only the path and counts for closed edits. The preview is masked,
// compacted and retained only when someone actually asks for the lines.
export function chatEditSummary(tool) {
  const entry = cachedEdit(tool)
  if (!entry) return null
  if (entry.summary === undefined) entry.summary = compute(tool, false)
  return entry.summary
}

export function chatDiff(tool) {
  const entry = cachedEdit(tool)
  if (!entry || entry.summary === null) return null
  const cached = entry.preview?.deref()
  if (cached) return cached
  const edit = compute(tool, true)
  // Keeping the transcript alive must not pin every previously expanded
  // preview. The original tool data remains available for reconstruction.
  if (edit) {
    const { file, created, added, removed } = edit
    entry.summary = { file, created, added, removed }
    entry.preview = new WeakRef(edit)
  } else entry.summary = null
  return edit
}
