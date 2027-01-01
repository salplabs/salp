import {
  createTextureHostContext,
  type TextureHostActions
} from '~/features/texture/textureContracts'
import type {
  ImageEditContext,
  ModelPreviewContext,
  ParticlePreviewContext
} from '~/workbench/preview/previewContext'
import type { EditorContexts } from '~/workbench/resources/editorServices'

/** What the studios read, for the services of a project. It keeps the features out of the session. */
export const featureContexts = (input: {
  model: ModelPreviewContext
  image: ImageEditContext
  particle: ParticlePreviewContext
  textureActions: TextureHostActions
  isCurrent(): boolean
}): Omit<EditorContexts, 'git'> => ({
  model: input.model,
  texture: createTextureHostContext(input.image, input.textureActions, input.isCurrent),
  particle: input.particle
})

/** Thumbnail drawers the model, block and structure features contribute. */
export { featureThumbnailDrawers } from './featureThumbnailDrawers'
/** Generated feature kinds (templates) the features contribute to Create Feature. */
export { featureGenerators } from './featureGenerators'
/** What the features lend to the agent. */
export { agentToolkits } from './agentToolkits'
