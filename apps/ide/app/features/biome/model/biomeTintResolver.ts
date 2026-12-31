import type { BiomeTintMethod, BiomeTints, BiomeTintUsage } from '@salplabs/ide-runtime/protocol'
import { normalizeAssetPath } from './pathUtils'
import type { BiomeTintCategory } from './biomeTint'

export type { BiomeTintMethod, BiomeTints, BiomeTintUsage }

export type BiomeTintUsageContext = {
  /**
   * The terrain atlas keys naming a texture and the block materials that
   * tint them, resolved by the layered index (buffer → project → vanilla).
   */
  requestBiomeTints?: (path: string) => Promise<BiomeTints>
  /** Stable owner identity for sharing answers across calls. */
  cacheKey?: object
  /** Monotonic project/index revision used to invalidate cached answers. */
  revision?: { readonly value: number }
}

const NO_TINTS: BiomeTints = { atlasKeys: [], usages: [] }

type ResolverCacheEntry = {
  revision: number
  tints: Map<string, Promise<BiomeTints>>
}

const resolverCache = new WeakMap<object, ResolverCacheEntry>()

function cacheFor(context: BiomeTintUsageContext): ResolverCacheEntry {
  if (!context.cacheKey || !context.revision) return { revision: -1, tints: new Map() }
  const revision = context.revision.value
  const cached = resolverCache.get(context.cacheKey)
  if (cached?.revision === revision) return cached
  const next: ResolverCacheEntry = { revision, tints: new Map() }
  resolverCache.set(context.cacheKey, next)
  return next
}

/**
 * What a biome tints through one texture, answered by the layered index.
 * Without an index, or while it is unavailable, nothing is tinted and the
 * category falls back to path inference.
 */
export async function resolveBiomeTints(
  context: BiomeTintUsageContext,
  texturePath: string
): Promise<BiomeTints> {
  const request = context.requestBiomeTints
  if (!request || !texturePath) return NO_TINTS
  const cache = cacheFor(context)
  const cached = cache.tints.get(texturePath)
  if (cached) return await cached
  const value: Promise<BiomeTints> = Promise.resolve()
    .then(() => request(texturePath))
    .catch(() => {
      // The index may still be loading; ask again on the next call.
      if (cache.tints.get(texturePath) === value) cache.tints.delete(texturePath)
      return NO_TINTS
    })
  cache.tints.set(texturePath, value)
  return await value
}

/** Infer the canonical tint category from a terrain key or concrete texture path. */
export function inferBiomeTintCategory(
  texturePath: string,
  terrainKey?: string | null
): BiomeTintCategory | null {
  const hint = normalizeAssetPath(`${terrainKey ?? ''}/${texturePath}`)
  if (/(?:^|[._/-])(?:water|flowing_water|still_water|bubble_column)(?:$|[._/-])/.test(hint))
    return 'water'
  if (/(?:^|[._/-])(?:dry_grass|tall_dry_grass|short_dry_grass|dead_bush)(?:$|[._/-])/.test(hint))
    return 'dry_foliage'
  if (
    /(?:^|[._/-])(?:grass|grass_block|tall_grass|short_grass|fern|double_plant_grass|seagrass)(?:$|[._/-])/.test(
      hint
    )
  )
    return 'grass'
  if (/(?:^|[._/-])(?:leaves?|vine|azalea|mangrove)(?:$|[._/-])/.test(hint)) return 'foliage'
  return null
}

/**
 * The tint category of a texture: the one its exact usages share (null when
 * they disagree), else inferred from its first terrain atlas key and path.
 */
export function biomeTintCategory(
  texturePath: string,
  tints: BiomeTints
): BiomeTintCategory | null {
  const categories = new Set(tints.usages.map(usage => tintMethodCategory(usage.tintMethod)))
  if (categories.size > 0) return categories.size === 1 ? [...categories][0]! : null
  return inferBiomeTintCategory(texturePath, tints.atlasKeys[0]?.key)
}

export function tintMethodCategory(
  method: BiomeTintMethod
): 'grass' | 'foliage' | 'dry_foliage' | 'water' {
  if (method === 'grass') return 'grass'
  if (method === 'dry_foliage') return 'dry_foliage'
  if (method === 'water') return 'water'
  return 'foliage'
}
