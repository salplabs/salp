import type { AssetKind } from '@salplabs/asset-source'

/** Classifies files for the shared preview invalidation bus. */
export function createAssetKindResolver() {
  const knownParticlePaths = new Set<string>()

  return function assetKindForPath(path: string, source?: string | null): AssetKind {
    if (/\.(?:png|jpe?g|tga|webp)$/i.test(path)) return 'texture'
    if (
      knownParticlePaths.has(path) ||
      /(?:^|\/)particles?\//i.test(path) ||
      /\.particle\.jsonc?$/i.test(path)
    ) {
      knownParticlePaths.add(path)
      return 'particle'
    }
    // Particle JSON is not required to live in a particles/ directory.
    if (source?.includes('particle_effect') && /particle_effect["']?\s*:/.test(source)) {
      knownParticlePaths.add(path)
      return 'particle'
    }
    return 'unknown'
  }
}
