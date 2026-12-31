import type { FlowAlignment } from '@salplabs/editor-flow'
import type { FlowEditorCapabilities } from './flowContracts'
import type { EditorActionGroup } from '~/workbench/editor/editorActions'
import { FLOW_KEYBINDS } from './flowCommandCatalog'

type Command = {
  [K in keyof FlowEditorCapabilities]: FlowEditorCapabilities[K] extends () => void ? K : never
}[keyof FlowEditorCapabilities]

/** The commands of the flow editor. Without one that is open, they only fill the settings. */
export function createFlowActionGroups(target?: FlowEditorCapabilities): EditorActionGroup[] {
  const run = (command: Command) => () => void target?.[command]()
  const nudge = (x: number, y: number) => () => target?.nudge(x, y)
  const navigate = (direction: 'left' | 'right' | 'up' | 'down') => () =>
    target?.navigate(direction)
  const align = (alignment: FlowAlignment) => () => target?.align(alignment)
  const cannotEdit = () => target?.canEdit() === false
  const cannotAddInside = () => target?.canAddInside() === false
  const cannotAlign = () => target?.canAlign() === false
  const cannotDelete = () => target?.canDelete() === false
  const hasNothing = () => target?.hasSelection() === false
  const editorOnly = { requiresEditorFocus: true, surfaces: { tabBar: false } as const }
  // The canvas bar and the context menu show these already.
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
        title: 'Add…',
        icon: 'i-lucide-plus',
        run: run('add'),
        defaultKeybind: FLOW_KEYBINDS.quickAdd,
        requiresEditorFocus: true,
        disabled: cannotEdit,
        ...canvasOwned
      },
      {
        id: 'flow.addInside',
        title: 'Add a setting to the selected card…',
        icon: 'i-lucide-list-plus',
        run: run('addInside'),
        defaultKeybind: FLOW_KEYBINDS.addInside,
        requiresEditorFocus: true,
        disabled: cannotAddInside,
        ...canvasOwned
      },
      {
        id: 'flow.addEvent',
        title: 'Add event',
        icon: 'i-lucide-zap',
        run: run('addEvent'),
        disabled: cannotEdit
      },
      {
        id: 'flow.addGroup',
        title: 'Add component group',
        icon: 'i-lucide-folder-plus',
        run: run('addGroup'),
        disabled: cannotEdit
      },
      {
        id: 'flow.duplicate',
        title: 'Duplicate selection',
        icon: 'i-lucide-copy',
        run: run('duplicate'),
        defaultKeybind: FLOW_KEYBINDS.duplicate,
        requiresEditorFocus: true,
        disabled: hasNothing,
        ...canvasOwned
      },
      {
        id: 'flow.copy',
        title: 'Copy selection',
        icon: 'i-lucide-copy-plus',
        run: run('copy'),
        defaultKeybind: FLOW_KEYBINDS.copy,
        requiresEditorFocus: true,
        disabled: hasNothing,
        ...canvasOwned
      },
      {
        id: 'flow.paste',
        title: 'Paste into Flow',
        icon: 'i-lucide-clipboard-paste',
        run: run('paste'),
        defaultKeybind: FLOW_KEYBINDS.paste,
        requiresEditorFocus: true,
        disabled: cannotEdit,
        ...canvasOwned
      },
      {
        id: 'flow.collapse',
        title: 'Collapse or expand groups',
        icon: 'i-lucide-panel-top',
        run: run('toggleCollapsed'),
        disabled: hasNothing,
        ...canvasOwned
      },
      {
        id: 'flow.relayout',
        title: 'Arrange all cards',
        icon: 'i-lucide-layout-dashboard',
        run: run('arrange'),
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
        disabled: cannotDelete,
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
        id: 'flow.showKeys',
        control: 'toggle',
        pressed: () => target?.showsKeys() ?? false,
        title: 'Show JSON keys instead of names',
        icon: 'i-lucide-braces',
        run: run('toggleKeys')
      },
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
        title: 'Expand all groups',
        icon: 'i-lucide-expand',
        run: run('expandAll'),
        ...canvasOwned
      },
      {
        id: 'flow.snap',
        control: 'toggle',
        pressed: () => target?.isSnapping() ?? true,
        title: 'Toggle snap to grid',
        icon: 'i-lucide-magnet',
        run: run('toggleSnapping'),
        ...canvasOwned
      },
      {
        id: 'flow.nextSearch',
        title: 'Next card found',
        icon: 'i-lucide-arrow-down',
        run: run('findNext'),
        defaultKeybind: FLOW_KEYBINDS.nextSearch,
        requiresEditorFocus: true,
        ...canvasOwned
      }
    ]
  }
  const commands: EditorActionGroup = {
    id: 'flow-commands',
    label: 'Flow',
    actions: [
      {
        id: 'flow.search',
        title: 'Find a card',
        icon: 'i-lucide-search',
        run: run('find'),
        defaultKeybind: FLOW_KEYBINDS.search,
        ...editorOnly
      },
      {
        id: 'flow.selectAll',
        title: 'Select all cards',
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
        pressed: () => target?.hasMinimap() ?? true,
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
        disabled: cannotDelete
      },
      {
        id: 'flow.navigateLeft',
        title: 'Select the card to the left',
        run: navigate('left'),
        defaultKeybind: FLOW_KEYBINDS.navigateLeft,
        ...editorOnly
      },
      {
        id: 'flow.navigateRight',
        title: 'Select the card to the right',
        run: navigate('right'),
        defaultKeybind: FLOW_KEYBINDS.navigateRight,
        ...editorOnly
      },
      {
        id: 'flow.navigateUp',
        title: 'Select the card above',
        run: navigate('up'),
        defaultKeybind: FLOW_KEYBINDS.navigateUp,
        ...editorOnly
      },
      {
        id: 'flow.navigateDown',
        title: 'Select the card below',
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
  return [editing, viewport, commands].map(group => ({
    ...group,
    actions: group.actions.map(action => ({ category: 'Flow', ...action }))
  }))
}
