import type { FlowEditorCapabilities } from './flowContracts'
import type { EditorActionGroup } from '~/workbench/editor/editorActions'
import {
  createEditorPanelActionGroup,
  type EditorPanelActionState,
  type EditorPanelCommandTarget
} from '~/workbench/panels/editorPanels'
import { FLOW_PANEL_DESCRIPTORS } from './flowPanels'
import { FLOW_KEYBINDS } from './flowCommandCatalog'

export function createFlowActionGroups(
  target: FlowEditorCapabilities,
  panelState?: EditorPanelActionState | null,
  controller?: EditorPanelCommandTarget | (() => EditorPanelCommandTarget | undefined)
): EditorActionGroup[] {
  type NoArgumentAction =
    | 'openSource'
    | 'focusSearch'
    | 'showShortcuts'
    | 'selectAll'
    | 'addGroup'
    | 'addEvent'
    | 'quickAdd'
    | 'deleteSelection'
    | 'duplicateSelection'
    | 'copySelection'
    | 'pasteClipboard'
    | 'fitView'
    | 'focusSelection'
    | 'reLayout'
    | 'expandAll'
    | 'toggleSelectionCollapsed'
    | 'nextSearchMatch'
    | 'zoomIn'
    | 'zoomOut'
    | 'resetZoom'
    | 'toggleMinimap'
    | 'toggleSnapToGrid'
  const run = (action: NoArgumentAction) => () => {
    const handler = target[action]
    if (typeof handler === 'function') void handler()
  }
  const nudge = (x: number, y: number) => () => target.nudgeSelection?.(x, y)
  const navigate = (direction: 'left' | 'right' | 'up' | 'down') => () =>
    target.navigateSelection?.(direction)
  type AlignMode = Parameters<NonNullable<FlowEditorCapabilities['alignSelection']>>[0]
  const align = (mode: AlignMode) => () => target.alignSelection?.(mode)
  const cannotAlign = () => target.canAlignSelection?.() === false
  const editorOnly = { requiresEditorFocus: true, surfaces: { tabBar: false } as const }
  // The canvas bar and selection overlay already show these; keep them as commands and shortcuts only.
  const canvasOwned = { surfaces: { tabBar: false } as const }
  const editing: EditorActionGroup = {
    id: 'flow-edit',
    label: 'Edit',
    actions: [
      {
        id: 'flow.source',
        title: 'Text Editor',
        icon: 'i-lucide-file-code-2',
        run: run('openSource')
      },
      {
        id: 'flow.quickAdd',
        title: 'Add node…',
        icon: 'i-lucide-plus',
        run: run('quickAdd'),
        defaultKeybind: FLOW_KEYBINDS.quickAdd,
        requiresEditorFocus: true,
        disabled: () => target.canEdit?.() === false
      },
      {
        id: 'flow.addEvent',
        title: 'Add event',
        icon: 'i-lucide-zap',
        run: run('addEvent'),
        disabled: () => target.canEdit?.() === false
      },
      {
        id: 'flow.addGroup',
        title: 'Add component group',
        icon: 'i-lucide-folder-plus',
        run: run('addGroup'),
        disabled: () => target.canEdit?.() === false
      },
      {
        id: 'flow.duplicate',
        title: 'Duplicate selected node',
        icon: 'i-lucide-copy',
        run: run('duplicateSelection'),
        defaultKeybind: FLOW_KEYBINDS.duplicate,
        requiresEditorFocus: true,
        disabled: () => target.canDuplicateSelection?.() === false,
        ...canvasOwned
      },
      {
        id: 'flow.copy',
        title: 'Copy selected node',
        icon: 'i-lucide-copy-plus',
        run: run('copySelection'),
        defaultKeybind: FLOW_KEYBINDS.copy,
        requiresEditorFocus: true,
        disabled: () => target.canCopySelection?.() === false
      },
      {
        id: 'flow.paste',
        title: 'Paste into Flow',
        icon: 'i-lucide-clipboard-paste',
        run: run('pasteClipboard'),
        defaultKeybind: FLOW_KEYBINDS.paste,
        requiresEditorFocus: true,
        disabled: () => target.canPasteClipboard?.() === false
      },
      {
        id: 'flow.collapse',
        title: 'Collapse/expand selection',
        icon: 'i-lucide-panel-top',
        run: run('toggleSelectionCollapsed'),
        disabled: () => target.canToggleSelectionCollapsed?.() === false,
        ...canvasOwned
      },
      {
        id: 'flow.relayout',
        title: 'Re-layout graph',
        icon: 'i-lucide-layout-dashboard',
        run: run('reLayout'),
        defaultKeybind: FLOW_KEYBINDS.relayout,
        requiresEditorFocus: true,
        ...canvasOwned
      },
      {
        id: 'flow.delete',
        title: 'Delete selection',
        icon: 'i-lucide-trash-2',
        color: 'error',
        run: run('deleteSelection'),
        defaultKeybind: FLOW_KEYBINDS.delete,
        requiresEditorFocus: true,
        disabled: () => target.canDeleteSelection?.() === false,
        ...canvasOwned
      }
    ]
  }
  const viewport: EditorActionGroup = {
    id: 'flow-viewport',
    label: 'Viewport',
    placement: 'end',
    actions: [
      {
        id: 'flow.zoomIn',
        title: 'Zoom in',
        icon: 'i-lucide-plus',
        run: run('zoomIn'),
        defaultKeybind: FLOW_KEYBINDS.zoomIn,
        requiresEditorFocus: true,
        ...canvasOwned
      },
      {
        id: 'flow.zoomOut',
        title: 'Zoom out',
        icon: 'i-lucide-minus',
        run: run('zoomOut'),
        defaultKeybind: FLOW_KEYBINDS.zoomOut,
        requiresEditorFocus: true,
        ...canvasOwned
      },
      {
        id: 'flow.fit',
        title: 'Fit graph to view',
        icon: 'i-lucide-focus',
        run: run('fitView'),
        defaultKeybind: FLOW_KEYBINDS.fitView,
        requiresEditorFocus: true,
        ...canvasOwned
      },
      {
        id: 'flow.fitSelection',
        title: 'Focus selection',
        icon: 'i-lucide-maximize-2',
        run: run('focusSelection'),
        defaultKeybind: FLOW_KEYBINDS.focusSelection,
        requiresEditorFocus: true,
        ...canvasOwned
      },
      {
        id: 'flow.expandAll',
        title: 'Expand all clusters',
        icon: 'i-lucide-expand',
        run: run('expandAll')
      },
      {
        id: 'flow.snap',
        control: 'toggle',
        pressed: () => target.snapToGrid?.() ?? true,
        title: 'Toggle snap to grid',
        icon: 'i-lucide-magnet',
        run: run('toggleSnapToGrid'),
        ...canvasOwned
      },
      {
        id: 'flow.nextSearch',
        title: 'Next search match',
        icon: 'i-lucide-arrow-down',
        run: run('nextSearchMatch'),
        defaultKeybind: FLOW_KEYBINDS.nextSearch,
        requiresEditorFocus: true
      }
    ]
  }
  const commands: EditorActionGroup = {
    id: 'flow-commands',
    label: 'Flow',
    actions: [
      {
        id: 'flow.search',
        title: 'Search Flow library',
        icon: 'i-lucide-search',
        run: run('focusSearch'),
        defaultKeybind: FLOW_KEYBINDS.search,
        ...editorOnly
      },
      {
        id: 'flow.selectAll',
        title: 'Select all Flow nodes',
        icon: 'i-lucide-box-select',
        run: run('selectAll'),
        defaultKeybind: FLOW_KEYBINDS.selectAll,
        ...editorOnly
      },
      {
        id: 'flow.resetZoom',
        title: 'Reset Flow zoom',
        icon: 'i-lucide-scan',
        run: run('resetZoom'),
        defaultKeybind: FLOW_KEYBINDS.resetZoom,
        ...editorOnly
      },
      {
        id: 'flow.minimap',
        control: 'toggle',
        pressed: () => target.minimapVisible?.() ?? true,
        title: 'Toggle Flow minimap',
        icon: 'i-lucide-map',
        run: run('toggleMinimap'),
        defaultKeybind: FLOW_KEYBINDS.minimap,
        ...editorOnly
      },
      {
        id: 'flow.shortcuts',
        title: 'Flow keyboard shortcuts',
        icon: 'i-lucide-keyboard',
        run: run('showShortcuts'),
        defaultKeybind: FLOW_KEYBINDS.shortcuts,
        ...editorOnly
      },
      {
        id: 'flow.alignLeft',
        title: 'Align Flow selection left',
        icon: 'i-lucide-align-start-vertical',
        run: align('left'),
        disabled: cannotAlign,
        ...canvasOwned
      },
      {
        id: 'flow.alignTop',
        title: 'Align Flow selection top',
        icon: 'i-lucide-align-start-horizontal',
        run: align('top'),
        disabled: cannotAlign,
        ...canvasOwned
      },
      {
        id: 'flow.distributeHorizontal',
        title: 'Distribute Flow selection horizontally',
        icon: 'i-lucide-align-horizontal-distribute-center',
        run: align('distribute-horizontal'),
        disabled: cannotAlign,
        ...canvasOwned
      },
      {
        id: 'flow.distributeVertical',
        title: 'Distribute Flow selection vertically',
        icon: 'i-lucide-align-vertical-distribute-center',
        run: align('distribute-vertical'),
        disabled: cannotAlign,
        ...canvasOwned
      },
      {
        id: 'flow.deleteBackward',
        title: 'Delete Flow selection with Backspace',
        run: run('deleteSelection'),
        defaultKeybind: FLOW_KEYBINDS.deleteBackward,
        ...editorOnly,
        disabled: () => target.canDeleteSelection?.() === false
      },
      {
        id: 'flow.navigateLeft',
        title: 'Select the Flow node to the left',
        run: navigate('left'),
        defaultKeybind: FLOW_KEYBINDS.navigateLeft,
        ...editorOnly
      },
      {
        id: 'flow.navigateRight',
        title: 'Select the Flow node to the right',
        run: navigate('right'),
        defaultKeybind: FLOW_KEYBINDS.navigateRight,
        ...editorOnly
      },
      {
        id: 'flow.navigateUp',
        title: 'Select the Flow node above',
        run: navigate('up'),
        defaultKeybind: FLOW_KEYBINDS.navigateUp,
        ...editorOnly
      },
      {
        id: 'flow.navigateDown',
        title: 'Select the Flow node below',
        run: navigate('down'),
        defaultKeybind: FLOW_KEYBINDS.navigateDown,
        ...editorOnly
      },
      {
        id: 'flow.nudgeLeft',
        title: 'Nudge Flow selection left',
        run: nudge(-1, 0),
        defaultKeybind: FLOW_KEYBINDS.nudgeLeft,
        ...editorOnly
      },
      {
        id: 'flow.nudgeRight',
        title: 'Nudge Flow selection right',
        run: nudge(1, 0),
        defaultKeybind: FLOW_KEYBINDS.nudgeRight,
        ...editorOnly
      },
      {
        id: 'flow.nudgeUp',
        title: 'Nudge Flow selection up',
        run: nudge(0, -1),
        defaultKeybind: FLOW_KEYBINDS.nudgeUp,
        ...editorOnly
      },
      {
        id: 'flow.nudgeDown',
        title: 'Nudge Flow selection down',
        run: nudge(0, 1),
        defaultKeybind: FLOW_KEYBINDS.nudgeDown,
        ...editorOnly
      },
      {
        id: 'flow.nudgeLeftLarge',
        title: 'Nudge Flow selection left by 10',
        run: nudge(-10, 0),
        defaultKeybind: FLOW_KEYBINDS.nudgeLeftLarge,
        ...editorOnly
      },
      {
        id: 'flow.nudgeRightLarge',
        title: 'Nudge Flow selection right by 10',
        run: nudge(10, 0),
        defaultKeybind: FLOW_KEYBINDS.nudgeRightLarge,
        ...editorOnly
      },
      {
        id: 'flow.nudgeUpLarge',
        title: 'Nudge Flow selection up by 10',
        run: nudge(0, -10),
        defaultKeybind: FLOW_KEYBINDS.nudgeUpLarge,
        ...editorOnly
      },
      {
        id: 'flow.nudgeDownLarge',
        title: 'Nudge Flow selection down by 10',
        run: nudge(0, 10),
        defaultKeybind: FLOW_KEYBINDS.nudgeDownLarge,
        ...editorOnly
      }
    ]
  }
  const panels = createEditorPanelActionGroup(FLOW_PANEL_DESCRIPTORS, panelState ?? null, {
    namespace: 'flow',
    category: 'Flow',
    controller
  })
  return [editing, viewport, commands, panels].map(group => ({
    ...group,
    actions: group.actions.map(action => ({ category: 'Flow', ...action }))
  }))
}
