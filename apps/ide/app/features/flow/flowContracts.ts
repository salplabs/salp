import type { ControllerSide } from './controllerFiles'
import type { FlowAlignment } from '@salpland/editor-flow'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeFlowTab extends IdeTabBase {
  kind: 'flow'
  path: string
  serverTimeline?: boolean
  controllerSide?: ControllerSide
  controllerFocus?: { id: string }
  documentId: string
}

type IdeFlowTabInput = {
  id?: string
  path: string
  serverTimeline?: boolean
  controllerSide?: ControllerSide
  controllerFocus?: { id: string }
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
    ...(input.serverTimeline ? { serverTimeline: true } : {}),
    ...(input.controllerFocus ? { controllerFocus: input.controllerFocus } : {}),
    ...(input.controllerSide ? { controllerSide: input.controllerSide } : {}),
    title: input.title ?? `Flow · ${titleFromPath(input.path)}`,
    preview: input.preview ?? false
  }
}

/** What commands and shortcuts can do with an open flow editor. */
export interface FlowEditorCapabilities {
  openSource(): void
  find(): void
  findNext(): void
  showShortcuts(): void
  selectAll(): void
  fitView(): void
  focusSelection(): void
  arrange(): void
  expandAll(): void
  toggleCollapsed(): void
  zoomIn(): void
  zoomOut(): void
  resetZoom(): void
  hasMinimap(): boolean
  isSnapping(): boolean
  showsKeys(): boolean
  toggleMinimap(): void
  toggleSnapping(): void
  toggleKeys(): void
  add(): void
  addEvent(): void
  addGroup(): void
  align(alignment: FlowAlignment): void
  nudge(x: number, y: number): void
  navigate(direction: 'left' | 'right' | 'up' | 'down'): void
  deleteSelection(): void
  duplicate(): void
  copy(): void
  paste(): void
  canEdit(): boolean
  canAlign(): boolean
  canDelete(): boolean
  hasSelection(): boolean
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
