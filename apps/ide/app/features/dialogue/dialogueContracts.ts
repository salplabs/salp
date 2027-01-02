import { sourceTab } from '~/workbench/editor/tabDefinition'

export const createDialogueTab = sourceTab('dialogue', 'Dialogue Studio')
export type DialogueTab = ReturnType<typeof createDialogueTab>

type DialogueEditorCapabilities = {
  addScene?: () => void
  duplicateScene?: () => void
  deleteScene?: () => void
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    dialogue: DialogueTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    dialogue?: DialogueEditorCapabilities
  }
}
