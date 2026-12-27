import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeFlowTab extends IdeTabBase {
  kind: 'flow'
  path: string
  documentId: string
}

type IdeFlowTabInput = {
  id?: string
  path: string
  documentId: string
  title?: string
  preview?: boolean
}

export function createFlowTab(input: IdeFlowTabInput): IdeFlowTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'flow',
    presentation: { icon: 'i-lucide-git-branch', primary: true, titlePrefix: 'Flow' },
    path: input.path,
    documentId: input.documentId,
    title: input.title ?? `Flow · ${titleFromPath(input.path)}`,
    preview: input.preview ?? false
  }
}

export type FlowEditorCapabilities = {
  openSource?: () => void
  focusSearch?: () => void
  showShortcuts?: () => void
  selectAll?: () => void
  fitView?: () => void
  focusSelection?: () => void
  reLayout?: () => void
  expandAll?: () => void
  toggleSelectionCollapsed?: () => void
  nextSearchMatch?: () => void
  zoomIn?: () => void
  zoomOut?: () => void
  resetZoom?: () => void
  minimapVisible?: () => boolean
  snapToGrid?: () => boolean
  toggleMinimap?: () => void
  toggleSnapToGrid?: () => void
  quickAdd?: () => void
  alignSelection?: (
    mode:
      | 'left'
      | 'center'
      | 'right'
      | 'top'
      | 'middle'
      | 'bottom'
      | 'distribute-horizontal'
      | 'distribute-vertical'
  ) => void
  nudgeSelection?: (x: number, y: number) => void
  navigateSelection?: (direction: 'left' | 'right' | 'up' | 'down') => void
  addGroup?: () => void | Promise<void>
  addEvent?: () => void
  deleteSelection?: () => void | Promise<void>
  duplicateSelection?: () => void | Promise<void>
  copySelection?: () => boolean | Promise<boolean>
  pasteClipboard?: () => boolean | Promise<boolean>
  canEdit?: () => boolean
  canAlignSelection?: () => boolean
  canDeleteSelection?: () => boolean
  canDuplicateSelection?: () => boolean
  canToggleSelectionCollapsed?: () => boolean
  canCopySelection?: () => boolean
  canPasteClipboard?: () => boolean
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    flow: IdeFlowTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    flow?: FlowEditorCapabilities
  }
}
