import type { IdeDialogueTab } from './dialogueContracts'
import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'

export function createDialogueSession(
  context: EditorSessionFactoryContext<IdeDialogueTab>
): EditorSessionSetup {
  const { sourceResource } = createSessionTools(context)
  return createSession([sourceResource(context.tab.path)], context, 'model')
}
