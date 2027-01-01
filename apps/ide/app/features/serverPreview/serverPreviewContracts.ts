import {
  createTabId,
  titleFromPath,
  type IdeTabBase,
  type EditorTabLifecycle
} from '~/workbench/editor/ideTabs'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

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
const lifecycle: EditorTabLifecycle = {
  editable: false,
  reloadable: true,
  identity: tab => `${tab.kind}:${normalizeDocumentPath(tab.path)}`
}
export function createServerEntityPreviewTab(
  input: ServerPreviewTabInput
): IdeServerEntityPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'server-entity-preview',
    path: input.path,
    title: input.title ?? titleFromPath(input.path),
    preview: input.preview ?? true,
    lifecycle,
    presentation: { icon: 'i-lucide-box', primary: true }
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
    preview: input.preview ?? true,
    lifecycle,
    presentation: { icon: 'i-lucide-box', primary: true }
  }
}
declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'server-entity-preview': IdeServerEntityPreviewTab
    'server-block-preview': IdeServerBlockPreviewTab
  }
}
