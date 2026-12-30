import { parseDiff, type DiffFile } from '../../../server/unified-diff.js'

export type PrFileChange = {
  status: DiffFile['status'] | 'copied' | 'unknown'
  previousPath: string | null
  binary: boolean
  counts: { added: number; removed: number } | null
}

export type PrDiffFile = DiffFile & { change: PrFileChange; blobs?: { before: string; after: string } }

const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/
const emptyBlobs = [
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]
const emptyBlob = (hash: string) => hash.length >= 7 && emptyBlobs.some(blob => blob.startsWith(hash))

function gitPath(path: string) {
  if (!path.startsWith('"') || !path.endsWith('"')) return path
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' }
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, escaped => {
    const bytes = escaped.match(/[0-7]{3}/g)
    if (bytes) return new TextDecoder().decode(Uint8Array.from(bytes, octal => parseInt(octal, 8)))
    return escapes[escaped.slice(1)] ?? escaped
  })
}

function headerPath(line: string, side: 'a/' | 'b/') {
  const path = gitPath(line.slice(4).split('\t', 1)[0])
  return path.startsWith(side) ? path.slice(2) : path
}

function newSection(start: number, git: boolean) {
  return {
    start, git, headers: false, oldPath: null as string | null, newPath: null as string | null,
    previousPath: null as string | null, destination: null as string | null,
    status: 'unknown' as PrFileChange['status'], binary: false,
    empty: false, hasHunk: false, incomplete: false, oldLeft: 0, newLeft: 0, blobs: undefined as PrDiffFile['blobs'],
  }
}

/** Preserve the common diff rows and read PR metadata from the same raw file sections. */
export function parsePrDiff(text: string): PrDiffFile[] {
  const lines = text.split(/\r?\n/)
  const files: PrDiffFile[] = []
  let section: ReturnType<typeof newSection> | undefined

  function finish(end: number) {
    if (!section) return
    const { start, status, previousPath, destination, oldPath, newPath, git, headers,
      binary, empty, hasHunk, incomplete, oldLeft, newLeft } = section
    const [file] = parseDiff(lines.slice(start, end).join('\n'))
    if (!file) return
    const operation = binary && (status === 'modified' || status === 'unknown') ? 'binary'
      : status === 'unknown' && hasHunk ? 'modified' : status
    const counts = !binary && !incomplete && oldLeft === 0 && newLeft === 0 &&
      (hasHunk ? file.added + file.removed > 0 : empty)
      ? { added: file.added, removed: file.removed } : null
    const quotedTarget = git ? / ("b\/(?:[^"\\]|\\.)*")$/.exec(lines[start])?.[1] : undefined
    const path = destination ?? (headers ? (newPath === '/dev/null' ? oldPath : newPath) : null)
      ?? (quotedTarget ? gitPath(quotedTarget).slice(2) : file.path)
    files.push({
      ...file, path, oldPath: previousPath ?? (oldPath === '/dev/null' ? null : oldPath ?? file.oldPath),
      status: operation === 'unknown' || operation === 'copied' ? file.status : operation,
      change: { status: operation, previousPath, binary, counts },
      ...(counts && section.blobs && { blobs: section.blobs }),
    })
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('diff --git ')) {
      finish(i)
      section = newSection(i, true)
      continue
    }

    const range = hunk.exec(line)
    if (section && (section.oldLeft > 0 || section.newLeft > 0)) {
      if (line === '\\ No newline at end of file') continue
      if (!range && /^[ +\-]/.test(line)) {
        if (line[0] !== '+') section.oldLeft--
        if (line[0] !== '-') section.newLeft--
        if (section.oldLeft < 0 || section.newLeft < 0) section.incomplete = true
        continue
      }
      section.incomplete = true
      section.oldLeft = section.newLeft = 0
    }

    const next = lines[i + 1]
    if (line.startsWith('--- ') && next?.startsWith('+++ ')) {
      if (!section || section.headers || section.hasHunk) {
        finish(i)
        section = newSection(i, false)
      }
      section.headers = true
      section.oldPath = headerPath(line, 'a/')
      section.newPath = headerPath(next, 'b/')
      if (section.oldPath === '/dev/null') section.status = 'added'
      else if (section.newPath === '/dev/null') section.status = 'deleted'
      i++
      continue
    }
    if (!section) continue

    if (range) {
      section.hasHunk = true
      section.oldLeft = Number(range[1] ?? 1)
      section.newLeft = Number(range[2] ?? 1)
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      section.binary = true
      if (section.status === 'unknown' || section.status === 'modified') {
        if (line.startsWith('Binary files /dev/null and ')) section.status = 'added'
        else if (line.endsWith(' and /dev/null differ')) section.status = 'deleted'
      }
    } else if (!line || line === '\\ No newline at end of file' || section.binary) {
      continue
    } else if (section.hasHunk || section.headers) {
      section.incomplete = true
    } else if (line.startsWith('new file mode ')) section.status = 'added'
    else if (line.startsWith('deleted file mode ')) section.status = 'deleted'
    else if (line.startsWith('rename from ')) {
      section.status = 'renamed'
      section.previousPath = gitPath(line.slice(12))
    } else if (line.startsWith('rename to ')) {
      section.status = 'renamed'
      section.destination = gitPath(line.slice(10))
    } else if (line.startsWith('copy from ') || line.startsWith('copy to ')) {
      section.status = 'copied'
      if (line.startsWith('copy from ')) section.previousPath = gitPath(line.slice(10))
      else section.destination = gitPath(line.slice(8))
    } else if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
      if (section.status === 'unknown') section.status = 'modified'
    } else {
      const index = /^index ([a-f\d]+)\.\.([a-f\d]+)(?: \d+)?$/i.exec(line)
      if (index) {
        const [, oldHash, newHash] = index.map(value => value.toLowerCase())
        const absentBefore = /^0+$/.test(oldHash)
        const absentAfter = /^0+$/.test(newHash)
        if (!absentBefore && !absentAfter && [oldHash, newHash].every(id => id.length >= 7 && id.length <= 64)) {
          section.blobs = { before: oldHash, after: newHash }
        }
        section.empty = (absentBefore && emptyBlob(newHash)) || (absentAfter && emptyBlob(oldHash))
        if (section.status === 'unknown' && oldHash !== newHash) {
          section.status = absentBefore ? 'added' : absentAfter ? 'deleted' : 'modified'
        }
      } else if (!/^(?:dis)?similarity index \d+%$/.test(line)) section.incomplete = true
    }
  }
  finish(lines.length)
  return files
}

// Different diff algorithms can pair lines differently even for identical
// blobs. A comment must still point at the same side, text and line number.
export function withPrContext(source: PrDiffFile, patch: string): PrDiffFile | null {
  if (!source.blobs || !source.change.counts) return null
  const [file, other] = parsePrDiff(patch)
  if (other || !file?.blobs || file.path !== source.path || !file.change.counts ||
    !file.blobs.before.startsWith(source.blobs.before) || !file.blobs.after.startsWith(source.blobs.after) ||
    file.added !== source.added || file.removed !== source.removed) return null
  let at = 0
  for (const row of source.lines) {
    if (row.kind === 'hunk' || row.kind === 'note') continue
    while (at < file.lines.length && (file.lines[at].old !== row.old || file.lines[at].new !== row.new)) at++
    if (file.lines[at]?.kind !== row.kind || file.lines[at]?.text !== row.text) return null
    at++
  }
  return { ...source, lines: file.lines }
}
