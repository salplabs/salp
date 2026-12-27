import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'

export function createServerPreviewSession(
  context: EditorSessionFactoryContext
): EditorSessionSetup {
  if (context.tab.kind !== 'server-entity-preview' && context.tab.kind !== 'server-block-preview')
    throw new Error('Server preview session factory received another tab kind.')
  const { previewResource } = createSessionTools(context)
  return createSession(
    [
      previewResource(context.tab.kind, context.tab.path, 'data'),
      previewResource(context.tab.kind, context.tab.path, 'viewer')
    ],
    context,
    'model'
  )
}
