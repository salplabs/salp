import { modelPreviewSeedKindForPath } from './modelKinds'
import { resolvePreviewAssetsFromCache } from './previewAssets'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

export type ResolveConnectedAnimationPathsOptions = {
  context?: ModelPreviewContext | null
  path: string
  /** Active geometry identifier wins over the tab seed when both exist. */
  preferredGeometryId?: string | null
  /** Extra paths that must appear in the result even if the cache omits them. */
  extraPaths: readonly (string | null | undefined)[]
  existingPaths: readonly string[]
}

/**
 * Resolve animation files linked to the model's seed. Cache hits with multiple
 * paths are stable; empty/single results may be stale while the language
 * server is still indexing client entities, so callers retry with `force`.
 * Returns candidates only. The session must check its captured source/request
 * ownership before publishing them into reactive editor state.
 */
export async function resolveConnectedAnimationPaths(
  options: ResolveConnectedAnimationPathsOptions,
  resolveOptions?: { force?: boolean }
): Promise<string[]> {
  const ctx = options.context
  if (!ctx) return []
  if (!resolveOptions?.force && options.existingPaths.length > 1) {
    return [...options.existingPaths]
  }
  const seedKind = modelPreviewSeedKindForPath(options.path)
  const assets = await resolvePreviewAssetsFromCache(
    ctx,
    options.path,
    seedKind ?? 'geometry',
    options.preferredGeometryId ?? null
  )
  const paths = [...(assets?.animationPaths ?? [])]
  for (const extra of options.extraPaths) {
    if (extra && !paths.includes(extra)) paths.unshift(extra)
  }
  if (paths.length === 0 && options.existingPaths.length > 0) {
    return [...options.existingPaths]
  }
  return paths
}

/** One short retry once the lightning index has had a chance to catch up. */
export async function resolveConnectedAnimationPathsWithRetry(
  options: ResolveConnectedAnimationPathsOptions
): Promise<string[]> {
  let paths = await resolveConnectedAnimationPaths(options, { force: true })
  if (paths.length > 0) return paths
  await new Promise(resolve => setTimeout(resolve, 400))
  paths = await resolveConnectedAnimationPaths(options, { force: true })
  return paths
}

/**
 * Canonical source text for a path when it is owned by the composite model
 * resource's bound document resources. Falls back to null when the resource
 * has not bound that path.
 */
export function canonicalModelSource(
  modelResource:
    | {
        sourceDocument(path: string | null | undefined): {
          flush(): Promise<void>
          source: { readonly value: string }
          snapshot?(): { source: string }
        } | null
      }
    | null
    | undefined,
  path: string | null | undefined
): Promise<string | null> {
  if (!path) return Promise.resolve(null)
  const sourceDocument = modelResource?.sourceDocument(path)
  if (!sourceDocument) return Promise.resolve(null)
  return sourceDocument
    .flush()
    .then(() => (sourceDocument.snapshot?.().source ?? sourceDocument.source.value) || null)
}
