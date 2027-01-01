import { createTextureHostContext, type TextureHostActions } from './texture/textureContracts'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import type { WorkspaceController } from '@salplabs/ide-core/workspace'
/**
 * IDE composition root: the only apps/ide module (besides feature code
 * itself) that wires concrete studio feature packages into the shell.
 *
 * Workbench activates synchronously with its full contribution.
 * Studio features register thin Open With / settings hosts immediately, then
 * demand-load per-feature contribution modules (editors + panels) so editor
 * presentations and `@salplabs/editor-*` model graphs stay off the cold graph.
 */
import {
  IdeFeatureCatalog,
  type IdeEditorContextSource,
  type IdeFeatureDescriptor
} from '~/workbench/editor/ideFeatureCatalog'
import type { IdeComposition } from '~/workbench/editor/ideComposition'
import { ideFeatureDescriptors } from './ideFeatures'

/** Build the application catalog without loading studio bodies. */
export function createIdeComposition(
  features: readonly IdeFeatureDescriptor[] = ideFeatureDescriptors
): IdeComposition {
  const contributions = new IdeFeatureCatalog(features)
  return { contributions, dispose: () => contributions.dispose() }
}

/** App-level context composition keeps feature host adapters out of the workbench. */
export function composeIdeEditorContexts(
  input: {
    model: unknown
    texture: ImageEditContext | null
    particle: unknown
    textureActions: TextureHostActions
    project(): unknown
    controller(): Pick<WorkspaceController, 'sources'>
  },
  features: readonly IdeFeatureDescriptor[] = ideFeatureDescriptors
): Record<string, unknown> {
  const sources: Record<IdeEditorContextSource, unknown> = {
    model: input.model,
    particle: input.particle,
    textureImage: input.texture,
    textureHost: input.texture
      ? createTextureHostContext(input.texture, input.textureActions, input)
      : null
  }
  const contexts: Record<string, unknown> = {
    model: sources.model,
    texture: sources.textureHost,
    particle: sources.particle
  }
  for (const feature of features) {
    const binding = feature.editorContext
    if (!binding) continue
    contexts[binding.key] = sources[binding.source] ?? null
  }
  return contexts
}

/** Thumbnail drawers the model, block and structure features contribute. */
export { featureThumbnailDrawers } from './featureThumbnailDrawers'
/** Generated feature kinds (templates) the features contribute to Create Feature. */
export { featureGenerators } from './featureGenerators'
