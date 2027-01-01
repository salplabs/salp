import { sourceTab } from '~/workbench/editor/tabDefinition'

export const createDialogueTab = sourceTab('dialogue', 'Dialogue Studio')
export type IdeDialogueTab = ReturnType<typeof createDialogueTab>

type DialogueEditorCapabilities = {
  addScene?: () => void
  duplicateScene?: () => void
  deleteScene?: () => void
}

declare module '~/workbench/tabs/ideTabs' {
  interface ContributedEditorTabs {
    dialogue: IdeDialogueTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    dialogue?: DialogueEditorCapabilities
  }
}
