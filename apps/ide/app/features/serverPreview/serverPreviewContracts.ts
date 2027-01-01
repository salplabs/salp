import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeServerEntityPreviewTab extends IdeTabBase {
  kind: 'server-entity-preview'
  path: string
}
export interface IdeServerBlockPreviewTab extends IdeTabBase {
  kind: 'server-block-preview'
  path: string
}
export type IdeServerPreviewTab = IdeServerEntityPreviewTab | IdeServerBlockPreviewTab
type ServerPreviewTabInput = { id?: string; path: string; title?: string; preview?: boolean }
export function createServerEntityPreviewTab(
  input: ServerPreviewTabInput
): IdeServerEntityPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'server-entity-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}
export function createServerBlockPreviewTab(
  input: ServerPreviewTabInput
): IdeServerBlockPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'server-block-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true
  }
}
declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'server-entity-preview': IdeServerEntityPreviewTab
    'server-block-preview': IdeServerBlockPreviewTab
  }
}
