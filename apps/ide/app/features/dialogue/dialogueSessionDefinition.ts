import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createDialogueSession } from './dialogueSession'
import { dialogueActionAdapter } from './dialogueActionAdapter'
import type { IdeDialogueTab } from './dialogueContracts'

export const dialogueSessionDefinition: SessionDefinition<IdeDialogueTab> = {
  kind: 'dialogue',
  createViewState: () => ({ selectedSceneIndex: 0, panels: null }),
  createSession: createDialogueSession,
  actionAdapter: dialogueActionAdapter
}
