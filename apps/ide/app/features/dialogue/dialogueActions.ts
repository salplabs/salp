import type { EditorAction, EditorActionGroup } from '~/workbench/editor/editorActions'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import { DIALOGUE_PANELS } from './dialoguePanels'

export type DialogueEditorActionState = {
  panels: EditorPanelActionState
  selectedSceneIndex: number
  sceneCount: number
  hasSelectedScene: boolean
}

export const dialoguePanelLayoutState = DIALOGUE_PANELS.layoutState

export function createDialogueEditorActions(
  state: DialogueEditorActionState | null,
  pane: EditorPaneHandle | null
): EditorActionGroup[] {
  const actions: EditorAction[] = [
    {
      id: 'dialogue.scene.add',
      title: 'Add Scene',
      icon: 'i-lucide-plus',
      tooltip: 'Add a dialogue scene',
      category: 'Dialogue Studio',
      run: () => pane?.capabilities?.dialogue?.addScene?.()
    },
    {
      id: 'dialogue.scene.duplicate',
      title: 'Duplicate Scene',
      icon: 'i-lucide-copy',
      tooltip: 'Duplicate the active dialogue scene',
      category: 'Dialogue Studio',
      disabled: () => !state?.hasSelectedScene,
      run: () => pane?.capabilities?.dialogue?.duplicateScene?.()
    },
    {
      id: 'dialogue.scene.delete',
      title: 'Delete Scene',
      icon: 'i-lucide-trash-2',
      tooltip: 'Delete the active dialogue scene',
      category: 'Dialogue Studio',
      disabled: () => !state?.hasSelectedScene,
      run: () => pane?.capabilities?.dialogue?.deleteScene?.()
    },
    {
      id: 'dialogue.source.open',
      title: 'Open Source File',
      icon: 'i-lucide-file-code-2',
      tooltip: 'Open the dialogue file as text',
      category: 'Dialogue Studio',
      run: () => pane?.capabilities?.assetLinks?.openSource?.()
    }
  ]

  return [
    {
      id: 'dialogue.editor',
      label: 'Dialogue Studio',
      displayMode: 'expanded',
      actions
    },
    DIALOGUE_PANELS.actionGroup(state?.panels, pane)
  ]
}
