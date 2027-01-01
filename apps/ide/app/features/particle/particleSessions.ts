import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'

export function createParticleEditSession(
  context: EditorSessionFactoryContext
): EditorSessionSetup {
  if (context.tab.kind !== 'particle-edit')
    throw new Error('Particle edit session factory received another tab kind.')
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
  context: EditorSessionFactoryContext
): EditorSessionSetup {
  if (context.tab.kind !== 'particle-preview')
    throw new Error('Particle preview session factory received another tab kind.')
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
