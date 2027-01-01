import { createTextureHostContext, type TextureHostActions } from './texture/textureContracts'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import type { WorkspaceController } from '@salplabs/ide-core/workspace'

/** App-level context composition keeps feature host adapters out of the workbench. */
export function composeIdeEditorContexts(input: {
  model: unknown
  texture: ImageEditContext | null
  particle: unknown
  textureActions: TextureHostActions
  project(): unknown
  controller(): Pick<WorkspaceController, 'sources'>
}): Record<string, unknown> {
  return {
    model: input.model,
    texture: input.texture && createTextureHostContext(input.texture, input.textureActions, input),
    particle: input.particle,
    // The voxel studio reads images itself, so it needs nothing of the texture studio.
    structure: input.texture
  }
}

/** Thumbnail drawers the model, block and structure features contribute. */
export { featureThumbnailDrawers } from './featureThumbnailDrawers'
/** Generated feature kinds (templates) the features contribute to Create Feature. */
export { featureGenerators } from './featureGenerators'
/** What the features lend to the agent. */
export { agentToolkits } from './agentToolkits'
