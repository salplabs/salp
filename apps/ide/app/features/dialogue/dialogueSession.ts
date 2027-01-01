import type { IdeDialogueTab } from './dialogueContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'

export function createDialogueSession(
  context: EditorSessionFactoryContext<IdeDialogueTab>
): EditorSessionSetup {
  const { sourceResource, services } = createSessionTools(context)
  return {
    resources: [sourceResource(context.tab.path)],
    context: services.contexts.model
  }
}
