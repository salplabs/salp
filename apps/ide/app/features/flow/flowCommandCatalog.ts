import type { ActionKeybind } from '~/utils/actions'

export const FLOW_KEYBINDS = {
  search: { key: 'f', primary: true },
  quickAdd: { key: 'a', shift: true },
  selectAll: { key: 'a', primary: true },
  duplicate: { key: 'd', primary: true },
  copy: { key: 'c', primary: true },
  paste: { key: 'v', primary: true },
  delete: { key: 'delete' },
  deleteBackward: { key: 'backspace' },
  relayout: { key: 'r' },
  focusSelection: { key: 'f' },
  fitView: { key: 'home' },
  nextSearch: { key: 'f3' },
  zoomIn: { key: '=' },
  zoomOut: { key: '-' },
  resetZoom: { key: '0' },
  minimap: { key: 'm' },
  shortcuts: { key: '?', shift: true },
  navigateLeft: { key: 'arrowleft' },
  navigateRight: { key: 'arrowright' },
  navigateUp: { key: 'arrowup' },
  navigateDown: { key: 'arrowdown' },
  nudgeLeft: { key: 'arrowleft', alt: true },
  nudgeRight: { key: 'arrowright', alt: true },
  nudgeUp: { key: 'arrowup', alt: true },
  nudgeDown: { key: 'arrowdown', alt: true },
  nudgeLeftLarge: { key: 'arrowleft', alt: true, shift: true },
  nudgeRightLarge: { key: 'arrowright', alt: true, shift: true },
  nudgeUpLarge: { key: 'arrowup', alt: true, shift: true },
  nudgeDownLarge: { key: 'arrowdown', alt: true, shift: true }
} as const satisfies Record<string, ActionKeybind>

type FlowShortcutItem = {
  id: string
  label: string
  keybind?: ActionKeybind
  keys?: string[]
}

export const FLOW_SHORTCUT_GROUPS: ReadonlyArray<{
  label: string
  items: readonly FlowShortcutItem[]
}> = [
  {
    label: 'Find and select',
    items: [
      { id: 'flow.search', label: 'Search the library and graph', keybind: FLOW_KEYBINDS.search },
      {
        id: 'flow.nextSearch',
        label: 'Jump to the next graph match',
        keybind: FLOW_KEYBINDS.nextSearch
      },
      {
        id: 'flow.selectAll',
        label: 'Select every visible node',
        keybind: FLOW_KEYBINDS.selectAll
      },
      {
        id: 'flow.fitSelection',
        label: 'Focus the selection',
        keybind: FLOW_KEYBINDS.focusSelection
      },
      { id: 'flow.fit', label: 'Fit the complete graph', keybind: FLOW_KEYBINDS.fitView },
      { id: 'flow.clearSelection', label: 'Clear selection or cancel', keys: ['Esc'] }
    ]
  },
  {
    label: 'Edit',
    items: [
      { id: 'flow.quickAdd', label: 'Add a node at the cursor', keybind: FLOW_KEYBINDS.quickAdd },
      { id: 'flow.quickAddSpace', label: 'Add a node (canvas focused)', keys: ['Space'] },
      {
        id: 'flow.wireDrop',
        label: 'Create and connect a node',
        keys: ['Drag port', 'Release on canvas']
      },
      { id: 'flow.copy', label: 'Copy selected node', keybind: FLOW_KEYBINDS.copy },
      { id: 'flow.paste', label: 'Paste into the selected target', keybind: FLOW_KEYBINDS.paste },
      { id: 'flow.duplicate', label: 'Duplicate selected node', keybind: FLOW_KEYBINDS.duplicate },
      {
        id: 'flow.delete',
        label: 'Delete selected nodes or connection',
        keybind: FLOW_KEYBINDS.delete
      },
      { id: 'flow.navigate', label: 'Move the selection along the graph', keys: ['Arrow keys'] },
      { id: 'flow.nudge', label: 'Nudge selected nodes', keys: ['Alt', 'Arrow keys'] },
      { id: 'flow.nudgeLarge', label: 'Nudge by 10 pixels', keys: ['Alt', 'Shift', 'Arrow keys'] }
    ]
  },
  {
    label: 'Canvas',
    items: [
      {
        id: 'flow.relayout',
        label: 'Re-layout the graph or selection',
        keybind: FLOW_KEYBINDS.relayout
      },
      { id: 'flow.zoomOut', label: 'Zoom out', keybind: FLOW_KEYBINDS.zoomOut },
      { id: 'flow.zoomIn', label: 'Zoom in', keybind: FLOW_KEYBINDS.zoomIn },
      { id: 'flow.resetZoom', label: 'Reset zoom to 100%', keybind: FLOW_KEYBINDS.resetZoom },
      { id: 'flow.minimap', label: 'Toggle the minimap', keybind: FLOW_KEYBINDS.minimap },
      { id: 'flow.pan', label: 'Pan the canvas', keys: ['Drag'] },
      { id: 'flow.marquee', label: 'Add nodes with a marquee', keys: ['Shift', 'Drag'] },
      { id: 'flow.freeDrag', label: 'Move without snapping', keys: ['Alt', 'Drag'] },
      {
        id: 'flow.contextMenu',
        label: 'Actions for the item under the cursor',
        keys: ['Right-click']
      }
    ]
  }
]
