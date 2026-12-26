type Source = { extension?: string; file?: string }

// Only report resources already returned by the selected profile, never infer installation or access.
export function pluginSource(item: Source) {
  return item.extension || item.file?.replaceAll('\\', '/').match(/(?:^|\/)\.gigacode\/extensions\/([^/]+)\/skills\/[^/]+(?:\/[^/]+)?\/SKILL\.md$/i)?.[1]
}

export function pluginCatalog<T extends Source>(skills: T[], hooks: T[]) {
  const groups = new Map<string, { name: string; skills: T[]; hooks: T[] }>()
  for (const [kind, entries] of [['skills', skills], ['hooks', hooks]] as const) {
    for (const entry of entries) {
      const name = pluginSource(entry)
      if (!name) continue
      const group = groups.get(name) ?? { name, skills: [], hooks: [] }
      group[kind].push(entry)
      groups.set(name, group)
    }
  }
  return [...groups.values()]
}
