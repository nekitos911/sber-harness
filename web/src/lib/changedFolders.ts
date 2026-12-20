/** Presentation only. A group never changes which paths are eligible for a commit. */
export function changesByKind<T extends { path: string }>(files: T[]) {
  const groups = new Map<string, T[]>()
  for (const file of files) {
    const p = file.path.replaceAll('\\', '/')
    const label = p.endsWith('/') ? 'Вложенные репозитории и деревья'
      : /(?:^|\/)(?:tmp|temp|\.cache|target|node_modules|coverage|dist)\/|\.(?:tmp|bak|log|swp)$|~$/i.test(p) ? 'Временные файлы и сборки'
      : /(?:^|\/)(?:docs?\/|readme(?:\.|$)|changelog(?:\.|$))|\.(?:mdx?|rst|adoc|pdf)$/i.test(p) ? 'Документация'
      : 'Исходники и другие файлы'
    const items = groups.get(label)
    if (items) items.push(file)
    else groups.set(label, [file])
  }
  return [...groups].map(([label, files]) => ({ dir: label, label, files }))
}

export function changedFolders<T extends { path: string }>(files: T[]) {
  const groups = new Map<string, T[]>()
  for (const file of files) {
    const path = file.path.replaceAll('\\', '/')
    const dir = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    const group = groups.get(dir)
    if (group) group.push(file)
    else groups.set(dir, [file])
  }
  const dirs = [...groups.keys()]
  return [...groups].map(([dir, files]) => {
    const parts = dir.split('/')
    let label = parts.at(-1) || 'В корне'
    for (let depth = 2; depth <= parts.length && dirs.some((other) => other !== dir && (other === label || other.endsWith('/' + label))); depth++) {
      label = parts.slice(-depth).join('/')
    }
    return { dir, label: !dir ? label : parts.length <= 2 || label === dir ? dir : `${parts[0]}/…/${label}`, files }
  })
}
