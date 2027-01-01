import type { IdeServerPreviewTab } from './serverPreviewContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'

export function createServerPreviewSession(
  context: EditorSessionFactoryContext<IdeServerPreviewTab>
): EditorSessionSetup {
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
