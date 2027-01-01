import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createDialogueSession } from './dialogueSession'
import { dialogueActionAdapter } from './dialogueActionAdapter'
import { createDialogueTab, type IdeDialogueTab } from './dialogueContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export const dialogueSessionDefinition: SessionDefinition<IdeDialogueTab> = {
  kind: 'dialogue',
  recovery: {
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input && createDialogueTab(input)
    }
  },
  createViewState: () => ({ selectedSceneIndex: 0, panels: null }),
  createSession: createDialogueSession,
  actionAdapter: dialogueActionAdapter
}
