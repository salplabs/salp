import type { IdeParticlePreviewTab, IdeParticleEditTab } from './particleContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'

export function createParticleEditSession(
  context: EditorSessionFactoryContext<IdeParticleEditTab>
): EditorSessionSetup {
  const { sourceResource, previewResource, services } = createSessionTools(context)
  const handle = sourceResource(context.tab.path, { readsJson: true })
  return {
    resources: [
      handle,
      previewResource('particle', context.tab.path),
      acquireLinkedFiles(context, { readsJson: true })
    ],
    context: services.contexts.particle
  }
}

export function createParticlePreviewSession(
  context: EditorSessionFactoryContext<IdeParticlePreviewTab>
): EditorSessionSetup {
  const { sourceResource, previewResource, services } = createSessionTools(context)
  return {
    resources: [
      sourceResource(context.tab.path, { readsJson: true }),
      previewResource('particle', context.tab.path)
    ],
    context: services.contexts.particle
  }
}
