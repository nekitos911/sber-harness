import type { ModelCatalogUpdate } from '../types.ts'

const revision = (v?: ModelCatalogUpdate) => v?.catalogRevision ?? v?.catalog?.revision

/** Unversioned replies from old servers can supply initial data but cannot replace a revisioned catalogue. */
export function catalogOrder(current: ModelCatalogUpdate | undefined, incoming: ModelCatalogUpdate): number {
  if (!current) return 1
  const before = revision(current), after = revision(incoming)
  if (before != null && after != null) return after - before
  if (before != null) return -1
  if (after != null) return 1
  const age = current.catalog?.at, at = incoming.catalog?.at
  return age != null ? (at ?? -1) - age : 1
}

export function mergeCatalog(current: ModelCatalogUpdate | undefined, incoming: ModelCatalogUpdate): ModelCatalogUpdate {
  const order = catalogOrder(current, incoming)
  if (current && order < 0) {
    const { models, defaultModel, catalog, catalogRevision } = current
    return { models, defaultModel, catalog, catalogRevision }
  }
  const models = order === 0 ? current?.models ?? incoming.models : incoming.models ?? current?.models
  const defaultModel = order === 0
    ? current?.defaultModel !== undefined ? current.defaultModel : incoming.defaultModel
    : incoming.defaultModel !== undefined ? incoming.defaultModel : current?.defaultModel
  return {
    models, defaultModel,
    catalogRevision: revision(incoming) ?? revision(current),
    catalog: order === 0 && current?.catalog ? current.catalog : incoming.catalog === undefined
      ? order > 0 && revision(incoming) !== undefined ? undefined : current?.catalog
      : incoming.catalog,
  }
}
