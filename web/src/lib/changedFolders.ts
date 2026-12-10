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
