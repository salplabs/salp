import type { IdeServerPreviewTab } from './serverPreviewContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'

export function createServerPreviewSession(
  context: EditorSessionFactoryContext<IdeServerPreviewTab>
): EditorSessionSetup {
  const { previewResource, services } = createSessionTools(context)
  return {
    resources: [
      previewResource(context.tab.kind, context.tab.path, 'data'),
      previewResource(context.tab.kind, context.tab.path, 'viewer')
    ],
    context: services.contexts.model
  }
}
