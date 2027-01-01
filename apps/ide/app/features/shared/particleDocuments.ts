import type { ParticleDocument } from '@salplabs/particle-renderer/core'
import { assetJsonPathCandidates } from '~/workbench/preview/assetStore'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

type ParticleDocumentContext = Pick<ModelPreviewContext, 'readText' | 'parseJsonc' | 'assetStore'> &
  Partial<Pick<ModelPreviewContext, 'requestLightningFind'>>

/**
 * The particle file an identifier or path names: what the project index knows
 * under that identifier, else a file where Bedrock packs keep it.
 */
export async function resolveParticleDocument(
  context: ParticleDocumentContext,
  reference: string,
  sourcePath?: string
): Promise<(ParticleDocument & { path: string }) | null> {
  const indexed =
    reference.includes(':') && context.requestLightningFind
      ? await context
          .requestLightningFind({
            fileType: 'particle',
            cacheKey: 'identifier',
            matches: [reference],
            fetchAll: true
          })
          .catch(() => [])
      : []
  for (const candidate of [...new Set([...indexed, reference])]) {
    if (context.assetStore) {
      const found = await context.assetStore
        .resolveAssetJsonReference(candidate, sourcePath)
        .catch(() => null)
      if (found) return { path: found.path, source: found.source }
      continue
    }
    for (const path of assetJsonPathCandidates(candidate, sourcePath)) {
      try {
        const source = await context.parseJsonc(await context.readText(path))
        if (source && typeof source === 'object' && !Array.isArray(source))
          return { path, source: source as Record<string, unknown> }
      } catch {
        // Not there; try the next place.
      }
    }
  }
  return null
}
