import { ParticleRuntime } from '@salplabs/particle-renderer'
import { resolvePreviewTextureSource } from '~/shared/preview/assetStore'
import { resolveParticleDocument } from '../shared/particleDocuments'
import type { ParticleEffectsContext } from './animationEffects'

/** A particle runtime resolving its documents and textures through the project. */
export function createParticleRuntime(context: ParticleEffectsContext): ParticleRuntime {
  return new ParticleRuntime({
    fixedStep: 1 / 60,
    maxSubSteps: 8,
    maxParticles: 1000,
    assets: {
      resolveParticle: (reference, sourcePath) =>
        resolveParticleDocument(context, reference, sourcePath),
      resolveTexture: (reference, sourcePath) =>
        context.assetStore
          ? context.assetStore.resolveAssetReference(reference, sourcePath)
          : resolvePreviewTextureSource(context, reference, sourcePath)
    }
  })
}
