export interface DraftFile { path: string; name: string; image: boolean }
export interface DraftSnapshot {
  text: string
  files: DraftFile[]
  start: number
  end: number
  direction: 'forward' | 'backward' | 'none'
}

type Shortcut = Pick<KeyboardEvent, 'code' | 'key' | 'keyCode' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'defaultPrevented'>
export function historyShortcut(e: Shortcut) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey === e.metaKey) return
  const code = e.code && e.code !== 'Unidentified' ? e.code : 'Key' + e.key.toUpperCase()
  if (code === 'KeyZ') return e.shiftKey ? 'redo' : 'undo'
  if (code === 'KeyY' && !e.shiftKey) return 'redo'
}

const maxEdits = 64
const maxUnits = 256 * 1024 // UTF-16 units. Large pastes are only slot references, never their payloads.
const mergeMs = 800
const size = (s: DraftSnapshot) => s.text.length + s.files.reduce((n, file) => n + file.path.length + file.name.length + 32, 0)
const sameFiles = (a: DraftFile[], b: DraftFile[]) => a === b || (a.length === b.length && a.every((file, i) => file === b[i]))

function group(before: DraftSnapshot, after: DraftSnapshot, type: string) {
  if (after.start !== after.end || !sameFiles(before.files, after.files)) return
  if (type === 'insertText') {
    // Typing over a selection starts a new group. Subsequent letters belong to that replacement.
    const n = after.start - before.start
    if (n > 0 && n <= 2 && !after.text.slice(before.start, after.start).includes('\n')) return type
  }
  if (before.start === before.end && (type === 'deleteContentBackward' || type === 'deleteContentForward')) return type
}

/** One timeline for native edits and changes made outside the textarea, local to the mounted draft. */
export class ComposerHistory {
  private edits: { before: DraftSnapshot; after: DraftSnapshot; size: number }[] = []
  private cursor = 0
  private burst?: { type: string; at: number }

  record(before: DraftSnapshot, after: DraftSnapshot, inputType = '', now = Date.now()) {
    if (before.text === after.text && sameFiles(before.files, after.files)) return
    this.edits.length = this.cursor
    const previous = this.edits.at(-1)
    const type = group(before, after, inputType)
    if (previous && type && this.burst?.type === type && now - this.burst.at < mergeMs &&
        before.start === before.end && previous.after.start === before.start &&
        previous.after.text === before.text && sameFiles(previous.after.files, before.files)) {
      before = previous.before
      this.edits.pop()
    }
    this.edits.push({ before, after, size: size(before) + size(after) })
    let units = this.edits.reduce((n, edit) => n + edit.size, 0)
    while (this.edits.length > maxEdits || units > maxUnits) units -= this.edits.shift()!.size
    this.cursor = this.edits.length
    this.burst = type ? { type, at: now } : undefined
  }

  undo() {
    this.burst = undefined
    if (this.cursor) return this.edits[--this.cursor].before
  }

  redo() {
    this.burst = undefined
    if (this.cursor < this.edits.length) return this.edits[this.cursor++].after
  }

  clear() {
    this.edits.length = this.cursor = 0
    this.burst = undefined
  }
}
