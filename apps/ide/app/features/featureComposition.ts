import {
  createTextureHostContext,
  type TextureHostActions
} from '~/features/texture/textureContracts'
import type { PreviewInputs } from '~/files/useIdePreviewServices'
import { modelContext } from './model/modelContext'
import { particleContext } from './particle/particleContext'
import type { EditorContexts } from '~/workbench/resources/editorServices'

/** What the studios read, for the services of a project. It keeps the features out of the session. */
export const featureContexts = (input: {
  previews: PreviewInputs
  textureActions: TextureHostActions
  isCurrent(): boolean
}): Omit<EditorContexts, 'git'> => ({
  model: modelContext(input.previews),
  texture: createTextureHostContext(input.previews, input.textureActions, input.isCurrent),
  particle: particleContext(input.previews)
})

/** Thumbnail drawers the model, block and structure features contribute. */
export { featureThumbnailDrawers } from './featureThumbnailDrawers'
/** Generated feature kinds (templates) the features contribute to Create Feature. */
export { featureGenerators } from './featureGenerators'
/** What the features lend to the agent. */
export { agentToolkits } from './agentToolkits'
