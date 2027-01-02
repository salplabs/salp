import { createTabId, titleFromPath, type EditorTabBase } from '~/workbench/tabs/editorTabs'

export interface ServerEntityPreviewTab extends EditorTabBase {
  kind: 'server-entity-preview'
  path: string
}
export interface ServerBlockPreviewTab extends EditorTabBase {
  kind: 'server-block-preview'
  path: string
}
export type ServerPreviewTab = ServerEntityPreviewTab | ServerBlockPreviewTab
type ServerPreviewTabInput = { id?: string; path: string; title?: string; preview?: boolean }
export function createServerEntityPreviewTab(input: ServerPreviewTabInput): ServerEntityPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'server-entity-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}
export function createServerBlockPreviewTab(input: ServerPreviewTabInput): ServerBlockPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'server-block-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}
declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    'server-entity-preview': ServerEntityPreviewTab
    'server-block-preview': ServerBlockPreviewTab
  }
}
