export function coordinationNotice(subtype: string | undefined, text: string) {
  if (!subtype || !['path_overlap', 'contract_confirmation', 'contract_proposal'].includes(subtype)) return null
  let value
  try { value = JSON.parse(text) } catch { return null }
  if (!value || !Number.isSafeInteger(value.revision)) return null
  if (subtype === 'path_overlap') {
    if (value.kind !== subtype || typeof value.file !== 'string' || !Array.isArray(value.nodes)) return null
    const relations: Record<string, string> = { common_integration: 'Изменения встретятся при общей проверке.',
      common_target: 'Назначена общая цель интеграции.', independent_targets: 'У исполнителей разные целевые ветки.',
      unknown: 'Общая цель пока не подтверждена.' }
    return { label: 'Параллельная работа над файлом', summary: value.file, detail: relations[value.relation] || '',
      nodeIds: value.nodes.map((n: { nodeId?: unknown } | null) => n?.nodeId).filter((id: unknown): id is string => typeof id === 'string') as string[],
      revision: Number(value.revision) }
  }
  if (typeof value.body !== 'string' || typeof value.evidence !== 'string' ||
      !Array.isArray(value.producerIds) || !Array.isArray(value.consumerIds)) return null
  return { label: subtype === 'contract_confirmation' ? 'Контракт согласован' : 'Предложение по контракту',
    summary: typeof value.decision === 'string' ? value.decision : value.body, detail: value.evidence,
    nodeIds: [...new Set([...value.producerIds, ...value.consumerIds].filter((id): id is string => typeof id === 'string'))], revision: Number(value.revision) }
}
