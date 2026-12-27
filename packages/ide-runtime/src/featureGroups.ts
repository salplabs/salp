/** Feature groups and model assets answered by the retained project index. */

import type {
  FeatureCatalogEntry,
  FeatureGroup,
  FileReferences,
  FeatureVisual,
  ModelAssets,
  VanillaVersion
} from '@salpland/protocol'
import { runLanguageQuery, type LanguageQueryConnection } from './languageQueries'

export type {
  FileReferenceLink,
  FileReferences,
  FileReferenceSite,
  FeatureGroup,
  FeatureGroupMember,
  FeatureVisual,
  ModelAssetOwner,
  ModelAssets,
  ModelGeometryBinding
} from '@salpland/protocol'
export type { LspRequestConnection } from './lspRequests'

/**
 * Request a single feature group for a project-relative path. With
 * `vanilla`, a `__vanilla__/` seed stays the release's own file and its
 * members resolve layered: the project's file at a member's pack path first.
 */
export async function requestFeatureGroup(
  connection: LanguageQueryConnection,
  path: string,
  vanilla?: VanillaVersion | null
): Promise<FeatureGroup> {
  const result = await runLanguageQuery(
    connection,
    { type: 'featureGroup', path, vanilla: vanilla ?? null },
    'featureGroup'
  )
  return result.group
}

/**
 * Who uses a project-relative path and what it uses, from the language
 * session's index; unsaved buffers are committed first.
 */
export async function requestFileReferences(
  connection: LanguageQueryConnection,
  path: string
): Promise<FileReferences> {
  const result = await runLanguageQuery(
    connection,
    { type: 'fileReferences', path },
    'fileReferences'
  )
  return result.references
}

/** Project files nothing is known to use, with why, from the language session's index. */
export async function requestUnusedFiles(
  connection: LanguageQueryConnection
): Promise<import('@salpland/protocol').UnusedFile[]> {
  const result = await runLanguageQuery(connection, { type: 'unusedFiles' }, 'unusedFiles')
  return result.files
}

/** Request all feature groups from the language session's current project index. */
export async function requestFeatureGroups(
  connection: LanguageQueryConnection
): Promise<FeatureGroup[]> {
  const result = await runLanguageQuery(connection, { type: 'featureGroups' }, 'featureGroups')
  return result.groups
}

/**
 * The model owners of a path and the assets each binds. With `vanilla`, the
 * project (unsaved buffers included) is layered over that release and every
 * path is final: a project path or a `__vanilla__/` resource path.
 */
export async function requestModelAssets(
  connection: LanguageQueryConnection,
  path: string,
  vanilla?: VanillaVersion | null
): Promise<ModelAssets> {
  const result = await runLanguageQuery(
    connection,
    { type: 'modelAssets', path, vanilla: vanilla ?? null },
    'modelAssets'
  )
  return result.assets
}

/**
 * What shows the feature a path defines: its model, block, sprite or
 * structure, resolved by the index without reading files, layered over
 * `vanilla` like `requestModelAssets`.
 */
export async function requestFeatureVisual(
  connection: LanguageQueryConnection,
  path: string,
  vanilla?: VanillaVersion | null
): Promise<FeatureVisual> {
  const result = await runLanguageQuery(
    connection,
    { type: 'featureVisual', path, vanilla: vanilla ?? null },
    'featureVisual'
  )
  return result.visual
}

/**
 * Every definition of a duplicable file type in the project index, named
 * from its language files; versioned definitions are one entry's variants.
 */
export async function requestFeatureCatalog(
  connection: LanguageQueryConnection,
  kind: string
): Promise<FeatureCatalogEntry[]> {
  const result = await runLanguageQuery(
    connection,
    { type: 'featureCatalog', kind },
    'featureCatalog'
  )
  return result.entries
}

/** Add authoritative saved-build imports to each group without merging shared members across groups. */
export function includeBuildDependencies(
  groups: FeatureGroup[],
  graph: import('@salpland/protocol').BuildDependencyGraph
): FeatureGroup[] {
  if (!graph.current) return groups
  const nodes = new Map(graph.nodes.map(node => [node.path, node]))
  return groups.map(group => {
    const present = new Set(group.members.map(member => member.path))
    const visited = new Set<string>()
    const pending = [...present, ...(group.seedPath ? [group.seedPath] : [])]
    const imported = new Set<string>()
    while (pending.length) {
      const path = pending.pop()!
      if (visited.has(path)) continue
      visited.add(path)
      const node = nodes.get(path)
      if (!node) continue
      for (const dependency of [...node.imports, ...(node.generatedBy ? [node.generatedBy] : [])]) {
        if (!dependency || dependency.startsWith('/') || dependency.split('/').includes('..'))
          continue
        // Virtual outputs have no authored file to open; retain their generator
        // and traverse the virtual node for its own dependencies instead.
        if (!present.has(dependency) && !nodes.get(dependency)?.generatedBy)
          imported.add(dependency)
        pending.push(dependency)
      }
    }
    return {
      ...group,
      members: [
        ...group.members,
        ...[...imported]
          .sort()
          .map(path => ({ path, kind: 'file', role: 'imported', identifiers: [] }))
      ]
    }
  })
}
