import { controlsDialog } from '~/workbench/panels/controlsDialog'
import type { Accessor } from '@solidjs/signals'
import type { FlowPanelLayout } from './runtime'
import type { FlowAlignMode } from '@salpland/editor-flow'
import type { FlowEditorWorkspaceProps, FlowPoint } from './contracts'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { FlowLocalState } from '@salpland/editor-flow'
import type { FlowEditingSession } from '../flowTransactions'
import type { FlowQuickAddContext } from '../flowQuickAdd'
import type { FlowPendingPort } from './connections'

export type Dependencies = {
  panelLayout: FlowPanelLayout
  props: FlowEditorWorkspaceProps
  focusLibrarySearch: (select?: boolean) => void
  selectAllNodes: () => void
  fitView: (markDirty?: boolean) => void
  fitSelection: (markDirty?: boolean) => void
  relayout: () => void
  expandAll: () => void
  toggleSelectionCollapsed: () => void
  nextSearchMatch: (direction?: number) => void
  zoomBy: (direction: 1 | -1) => void
  resetZoom: () => void
  minimapVisible: Accessor<boolean>
  snapToGrid: Accessor<boolean>
  toggleMinimap: () => void
  toggleSnapToGrid: () => void
  openQuickAdd: (
    screen?: FlowPoint | undefined,
    context?: FlowQuickAddContext,
    connection?: FlowPendingPort | undefined
  ) => void
  alignSelection: (mode: FlowAlignMode) => void
  nudgeSelection: (x: number, y: number) => void
  navigateSelection: (direction: 'left' | 'right' | 'up' | 'down') => void
  addGroup: () => void
  addNewEvent: () => void
  deleteSelection: () => Promise<void>
  duplicateSelected: () => Promise<void>
  copySelection: () => boolean
  pasteClipboard: () => Promise<boolean>
  alignableSelection: Accessor<string[]>
  canDeleteSelection: () => boolean
  canToggleSelectionCollapsed: () => boolean
  canDuplicateSelection: () => boolean
  canCopySelection: () => boolean
  canPasteClipboard: () => boolean
  beforeClose: () => void
  flush: () => Promise<void>
  persistTransientState: () => Promise<boolean>
  undo: () => Promise<boolean>
  redo: () => Promise<boolean>
  flowSession: FlowEditingSession<
    FlowLocalState,
    Pick<
      FlowLocalState,
      'selectedNodeIds' | 'selectedNodeId' | 'selectedGroupId' | 'selectedEdgeId'
    >
  >
  revert: () => Promise<boolean>
  canvas: HTMLElement | null
}
/** Both renderers expose the same canonical editor capabilities. */
export function createFlowHandle(deps: Dependencies): EditorPaneHandle {
  return {
    panels: deps.panelLayout,
    capabilities: {
      flow: {
        openSource: () => deps.props.onOpenSource?.(),
        focusSearch: () => deps.focusLibrarySearch(true),
        showShortcuts: () => controlsDialog.set(true),
        selectAll: deps.selectAllNodes,
        fitView: deps.fitView,
        focusSelection: deps.fitSelection,
        reLayout: deps.relayout,
        expandAll: deps.expandAll,
        toggleSelectionCollapsed: deps.toggleSelectionCollapsed,
        nextSearchMatch: deps.nextSearchMatch,
        zoomIn: () => deps.zoomBy(1),
        zoomOut: () => deps.zoomBy(-1),
        resetZoom: deps.resetZoom,
        minimapVisible: () => deps.minimapVisible(),
        snapToGrid: () => deps.snapToGrid(),
        toggleMinimap: deps.toggleMinimap,
        toggleSnapToGrid: deps.toggleSnapToGrid,
        quickAdd: () => deps.openQuickAdd(),
        alignSelection: deps.alignSelection,
        nudgeSelection: deps.nudgeSelection,
        navigateSelection: deps.navigateSelection,
        addGroup: deps.addGroup,
        addEvent: deps.addNewEvent,
        deleteSelection: deps.deleteSelection,
        duplicateSelection: deps.duplicateSelected,
        copySelection: deps.copySelection,
        pasteClipboard: deps.pasteClipboard,
        canEdit: () => deps.props.readonly !== true,
        canAlignSelection: () =>
          deps.props.readonly !== true && deps.alignableSelection().length > 1,
        canDeleteSelection: deps.canDeleteSelection,
        canToggleSelectionCollapsed: deps.canToggleSelectionCollapsed,
        canDuplicateSelection: deps.canDuplicateSelection,
        canCopySelection: deps.canCopySelection,
        canPasteClipboard: deps.canPasteClipboard
      }
    },
    beforeClose: deps.beforeClose,
    flush: deps.flush,
    persistTransientState: () => deps.persistTransientState().then(() => undefined),
    undo: deps.undo,
    redo: deps.redo,
    canUndo: () => deps.flowSession.canUndo,
    canRedo: () => deps.flowSession.canRedo,
    copySelection: async () => deps.copySelection(),
    pasteClipboard: deps.pasteClipboard,
    canCopySelection: deps.canCopySelection,
    canPasteClipboard: deps.canPasteClipboard,
    revert: async () => deps.revert(),
    focusEditor: () => deps.canvas?.focus({ preventScroll: true })
  }
}
