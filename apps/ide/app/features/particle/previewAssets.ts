import type { ResolvedParticleAssets } from './types'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : []
}

/**
 * Resolve the particle file's linked texture via lightning cache.
 * Falls back to `{ particlePath, texturePath: null }` when cache is empty.
 */
export async function resolveParticleAssets(
  context: Pick<ParticlePreviewContext, 'requestLightningCacheData'>,
  particlePath: string
): Promise<ResolvedParticleAssets> {
  try {
    const data = await context.requestLightningCacheData({
      fileType: 'particle',
      path: particlePath
    })
    if (Array.isArray(data)) {
      return { particlePath, texturePath: null }
    }
    const textures = asStringList(data.texturePath)
    return {
      particlePath,
      texturePath: textures[0] ?? null
    }
  } catch {
    return { particlePath, texturePath: null }
  }
}
