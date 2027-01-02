import { fileCategory } from '~/files/editorDefaults'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { DocumentStudioModel } from '~/workbench/studio/ui/documentStudio'
import { documentStudioPane } from '~/workbench/studio/ui/documentStudioPane'
import type { DialogueEditorActionState } from '../dialogueActions'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { defineDocumentEditor } from '~/workbench/studio/ui/documentEditor'
import { createDialogueTab, type DialogueTab } from '../dialogueContracts'
import type { DialogueStudioProps } from '../runtime/createDialogueStudio'

export const dialogueEditor = defineDocumentEditor<
  DialogueTab,
  DocumentStudioModel<DialogueStudioProps>,
  ModelPreviewContext,
  DialogueEditorActionState
>({
  tab: createDialogueTab,
  icon: 'i-lucide-messages-square',
  actionId: 'explorer.dialogueStudio',
  category: fileCategory('dialogue', 'Dialogue', 'message-square', {
    order: 20,
    balanced: 'dialogue',
    matches: ({ path, fileType }) =>
      fileType === 'dialogue' || /(^|\/)dialogue\/[^/]+\.jsonc?$/i.test(normalizeDocumentPath(path))
  }),
  async load() {
    const [{ DialogueEditor }, { dialogueActionAdapter }] = await Promise.all([
      import('./DialogueEditor'),
      import('../dialogueActionAdapter')
    ])
    return {
      component: DialogueEditor,
      createViewState: () => ({ selectedSceneIndex: 0, panels: null }),
      actionAdapter: dialogueActionAdapter,
      context: services => services.contexts.model,
      createPane: pane =>
        documentStudioPane(pane, (): DialogueStudioProps => {
          const { tab, session, readonly, actions, lspConnection, lspUri } = pane.context()
          return {
            documentKey: tab.id,
            modelValue: session.resources[0]!.source.value,
            readonly,
            actionState: actions.state,
            lspConnection,
            lspUri,
            filePath: tab.path,
            modelPreviewContext: session.context,
            onOpenSource: () => pane.emit({ type: 'open-source', path: tab.path }),
            onStateChange: state => pane.emit({ type: 'state-change', state })
          }
        }, ['actionState'])
    }
  }
})
