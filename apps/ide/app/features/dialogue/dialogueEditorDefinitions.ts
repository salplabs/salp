import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { createDialogueSession } from './dialogueSession'
import { dialogueActionAdapter } from './dialogueActionAdapter'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { documentResourceFor } from '~/workbench/editor/editorBindings'
import { createDialogueTab } from './dialogueContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export const dialogueEditorDefinitions: EditorPaneDefinition[] = [
  {
    type: 'dialogue',
    recovery: {
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        return input && typeof stored.documentId === 'string'
          ? createDialogueTab({ ...input, documentId: stored.documentId })
          : null
      }
    },
    createViewState: () => ({ selectedSceneIndex: 0, panels: null }),
    createSession: createDialogueSession,
    actionAdapter: dialogueActionAdapter as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'dialogue' ? context.tab : null
      return {
        documentKey: tab?.id ?? '',
        modelValue: documentResourceFor(context)?.source.value ?? '',
        readonly: context.readonly,
        actionState: context.actions.state,
        lspConnection: context.lspConnection,
        lspUri: context.lspUri,
        filePath: tab?.path ?? null,
        modelPreviewContext: editorSessionContext<ModelPreviewContext>(context.session),
        onOpenSource: tab?.path
          ? () => context.actions.emit({ type: 'open-source', path: tab.path })
          : undefined,
        onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state })
      }
    }
  }
]
