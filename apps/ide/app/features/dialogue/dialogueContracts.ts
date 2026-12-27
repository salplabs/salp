import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

export interface IdeDialogueTab extends IdeTabBase {
  kind: 'dialogue'
  path: string
  documentId: string
}

type IdeDialogueTabInput = {
  id?: string
  path: string
  documentId: string
  title?: string
  preview?: boolean
}

export function createDialogueTab(input: IdeDialogueTabInput): IdeDialogueTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'dialogue',
    path: input.path,
    documentId: input.documentId,
    title: input.title ?? `Dialogue Studio · ${titleFromPath(input.path)}`,
    preview: input.preview ?? false,
    presentation: {
      icon: 'i-lucide-messages-square',
      primary: true,
      titlePrefix: 'Dialogue Studio'
    },
    lifecycle: {
      editable: true,
      identity: tab => {
        if (tab.kind !== 'dialogue') throw new Error('Invalid Dialogue Studio tab.')
        return `${tab.kind}:${normalizeDocumentPath(tab.path)}:${tab.documentId}`
      }
    }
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
