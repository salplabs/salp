import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import { editorPanelsOf } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { createDialogueEditorActions, type DialogueEditorActionState } from './dialogueActions'

export const dialogueActionAdapter: EditorActionAdapter<DialogueEditorActionState> = {
  getState: viewState => ({
    panels: editorPanelsOf(viewState),
    selectedSceneIndex: Number(viewState.selectedSceneIndex ?? 0),
    sceneCount: Number(viewState.sceneCount ?? 0),
    hasSelectedScene: Boolean(viewState.hasSelectedScene ?? false)
  }),
  writeState: (viewState, state) => {
    Object.assign(viewState, {
      selectedSceneIndex: state.selectedSceneIndex,
      sceneCount: state.sceneCount,
      hasSelectedScene: state.hasSelectedScene
    })
  },
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus([
      ...createDialogueEditorActions(state, context.pane ?? null),
      ...createRuntimeLocalActionGroups(context)
    ]),
  createSettingsGroups: () => createDialogueEditorActions(dialogueActionAdapter.getState({}), null)
}
