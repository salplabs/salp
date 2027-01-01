import { fileCategory } from '~/files/editorDefaults'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { documentResourceFor } from '~/workbench/editor/editorBindings'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { defineDocumentEditor } from '~/workbench/studio/ui/documentEditor'
import { createDialogueTab, type IdeDialogueTab } from '../dialogueContracts'
import type { DialogueStudioProps } from '../runtime/createDialogueStudio'

export const dialogueEditor = defineDocumentEditor<IdeDialogueTab, DialogueStudioProps>({
  kind: 'dialogue',
  title: 'Dialogue Studio',
  icon: 'i-lucide-messages-square',
  actionId: 'explorer.dialogueStudio',
  category: fileCategory('dialogue', 'Dialogue', 'message-square', {
    order: 20,
    balanced: 'dialogue',
    matches: ({ path, fileType }) =>
      fileType === 'dialogue' || /(^|\/)dialogue\/[^/]+\.jsonc?$/i.test(normalizeDocumentPath(path))
  }),
  createTab: createDialogueTab,
  async load() {
    const [{ DialogueEditor }, { dialogueActionAdapter }] = await Promise.all([
      import('./DialogueEditor'),
      import('../dialogueActionAdapter')
    ])
    return {
      component: DialogueEditor,
      createViewState: () => ({ selectedSceneIndex: 0, panels: null }),
      actionAdapter: dialogueActionAdapter,
      context: contexts => contexts.model,
      quiet: ['actionState'],
      props: ({ tab, session, readonly, actions, lspConnection, lspUri }, emit) => ({
        documentKey: tab.id,
        modelValue: documentResourceFor(session)?.source.value ?? '',
        readonly,
        actionState: actions.state,
        lspConnection,
        lspUri,
        filePath: tab.path,
        modelPreviewContext: editorSessionContext(session),
        onOpenSource: () => emit({ type: 'open-source', path: tab.path }),
        onStateChange: state => emit({ type: 'state-change', state })
      })
    }
  }
})
