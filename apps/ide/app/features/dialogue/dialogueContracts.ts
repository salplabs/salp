import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeDialogueTab extends IdeTabBase {
  kind: 'dialogue'
  path: string
  sourceDocument: true
}

type IdeDialogueTabInput = {
  id?: string
  path: string
  title?: string
  preview?: boolean
}

export function createDialogueTab(input: IdeDialogueTabInput): IdeDialogueTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'dialogue',
    path: input.path,
    sourceDocument: true,
    title: input.title ?? `Dialogue Studio · ${titleFromPath(input.path)}`,
    preview: input.preview ?? false
  }
}

export type DialogueEditorCapabilities = {
  addScene?: () => void
  duplicateScene?: () => void
  deleteScene?: () => void
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    dialogue: IdeDialogueTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    dialogue?: DialogueEditorCapabilities
  }
}
