import { dialogueSessionDefinition } from '~/features/dialogue/dialogueSessionDefinition'
import { editorParts } from '~/workbench/editor/defineEditor'
import { documentResourceFor } from '~/workbench/editor/editorBindings'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { documentStudioPane } from '../../studio/ui/documentStudioPane'
import { DialogueEditor } from './DialogueEditor'

export const dialogueParts = editorParts({
  session: dialogueSessionDefinition,
  createPane: pane =>
    documentStudioPane(pane, () => {
      const { tab, session, readonly, actions, lspConnection, lspUri } = pane.context()
      return {
        documentKey: tab.id,
        modelValue: documentResourceFor(session)?.source.value ?? '',
        readonly,
        actionState: actions.state,
        lspConnection,
        lspUri,
        filePath: tab.path,
        modelPreviewContext: editorSessionContext(session),
        onOpenSource: () => pane.emit({ type: 'open-source', path: tab.path }),
        onStateChange: state => pane.emit({ type: 'state-change', state })
      }
    }, ['actionState']),
  component: DialogueEditor
})
