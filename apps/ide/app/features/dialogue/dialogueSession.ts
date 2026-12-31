import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { createSession, createSessionTools } from '~/workbench/editor/editorSessionFactories'

export function createDialogueSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'dialogue')
    throw new Error('Dialogue session factory received another tab kind.')
  const { sourceResource, parseJson } = createSessionTools(context)
  return createSession(
    [sourceResource(context.tab.path, 'json', parseJson, undefined, undefined, false, true)],
    context,
    'model'
  )
}
