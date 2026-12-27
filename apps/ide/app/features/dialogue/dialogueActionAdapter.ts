import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import {
  createDialogueEditorActions,
  dialoguePanelLayoutState,
  type DialogueEditorActionState
} from './dialogueActions'

export const dialogueActionAdapter: EditorActionAdapter<DialogueEditorActionState> = {
  getState: viewState => ({
    panels: dialoguePanelLayoutState(
      viewState.panels as Partial<EditorPanelActionState> | null | undefined
    ),
    selectedSceneIndex: Number(viewState.selectedSceneIndex ?? 0),
    sceneCount: Number(viewState.sceneCount ?? 0),
    hasSelectedScene: Boolean(viewState.hasSelectedScene ?? false)
  }),
  writeState: (viewState, state) => {
    Object.assign(viewState, {
      panels: state.panels,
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
