import type { IdeParticlePreviewTab, IdeParticleEditTab } from './particleContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'

export function createParticleEditSession(
  context: EditorSessionFactoryContext<IdeParticleEditTab>
): EditorSessionSetup {
  const { sourceResource, previewResource } = createSessionTools(context)
  const handle = sourceResource(context.tab.path, { readsJson: true })
  return createSession(
    [
      handle,
      previewResource('particle', context.tab.path),
      acquireLinkedFiles(context, { readsJson: true })
    ],
    context,
    'particle'
  )
}

export function createParticlePreviewSession(
  context: EditorSessionFactoryContext<IdeParticlePreviewTab>
): EditorSessionSetup {
  const { sourceResource, previewResource } = createSessionTools(context)
  return createSession(
    [
      sourceResource(context.tab.path, { readsJson: true }),
      previewResource('particle', context.tab.path)
    ],
    context,
    'particle'
  )
}
