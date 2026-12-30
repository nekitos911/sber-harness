type Field = { path: string[]; value: unknown }
export type Edit = Field & { label: string; error?: string; due: number }

export function validationError({ path, value }: Field) {
  if (path.join('.') === 'recovery.message' && typeof value === 'string' && !value.trim()) {
    return 'Введите сообщение для продолжения или верните сохранённый текст.'
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function fields(before: unknown, after: unknown, path: string[] = []): Field[] {
  if (Object.is(before, after)) return []
  if (object(after)) {
    const old = object(before) ? before : {}
    return Object.entries(after).flatMap(([key, value]) => fields(old[key], value, [...path, key]))
  }
  return after !== undefined && !equal(before, after) ? [{ path, value: after }] : []
}

export function fieldValue(source: unknown, path: string[]): unknown {
  return path.reduce<unknown>((value, key) => object(value) ? value[key] : undefined, source)
}

export function withField<T>(source: T, { path, value }: Field): T {
  const [key, ...rest] = path
  const obj: Record<string, unknown> = object(source) ? source : {}
  return { ...obj, [key]: rest.length ? withField(obj[key], { path: rest, value }) : value } as T
}

export function createSettingsQueue(send: (edit: Edit) => Promise<void>, changed: () => void, initial: Edit[] = []) {
  const pending = new Map(initial.map((edit) => [edit.path.join('\0'), edit]))
  let active: Edit | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false

  const pump = () => {
    clearTimeout(timer)
    if (!started || active) return
    const next = [...pending.entries()].filter(([, edit]) => !edit.error).sort((a, b) => a[1].due - b[1].due)[0]
    if (!next) return
    const [key, edit] = next
    if (edit.due > Date.now()) {
      timer = setTimeout(pump, edit.due - Date.now())
      return
    }
    const invalid = validationError(edit)
    if (invalid) {
      pending.set(key, { ...edit, error: invalid })
      changed()
      pump()
      return
    }
    active = edit
    changed()
    void send(edit).then(
      () => { if (pending.get(key) === edit) pending.delete(key) },
      (error: unknown) => {
        if (pending.get(key) === edit) pending.set(key, { ...edit, error: error instanceof Error ? error.message : String(error) })
      },
    ).finally(() => {
      active = null
      changed()
      pump()
    })
  }
  return {
    entries: () => [...pending.values()],
    active: () => active,
    start() { started = true; pump() },
    edit(edits: Field[], label: string, delayed: boolean) {
      for (const edit of edits) pending.set(edit.path.join('\0'), { ...edit, label, due: Date.now() + (delayed ? 500 : 0) })
      changed()
      pump()
    },
    flush() {
      for (const edit of pending.values()) if (!edit.error) edit.due = 0
      pump()
    },
    discardInvalid(edit: Edit) {
      const key = edit.path.join('\0')
      if (pending.get(key) !== edit || !edit.error || !validationError(edit)) return
      pending.delete(key)
      changed()
    },
    retry(edit: Edit) {
      const key = edit.path.join('\0')
      if (pending.get(key) !== edit || !edit.error) return
      pending.set(key, { ...edit, error: undefined, due: 0 })
      changed()
      pump()
    },
  }
}
