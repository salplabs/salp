import type { ActionKeybind } from '~/shell/actions/actions'

export const FLOW_KEYBINDS = {
  search: { key: 'f', primary: true },
  quickAdd: { key: 'a', shift: true },
  addInside: { key: 'enter', primary: true },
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
    label: 'Add and connect',
    items: [
      { id: 'flow.quickAddSpace', label: 'Add something here', keys: ['Space'] },
      { id: 'flow.quickAdd', label: 'Add something', keybind: FLOW_KEYBINDS.quickAdd },
      {
        id: 'flow.addInside',
        label: 'Add something to the card',
        keybind: FLOW_KEYBINDS.addInside
      },
      { id: 'flow.wireDrop', label: 'Connect, or add and connect', keys: ['Drag pin'] },
      { id: 'flow.wireMove', label: 'Move a connection', keys: ['Mod', 'Drag pin'] },
      {
        id: 'flow.wireBreak',
        label: 'Delete the connections of a pin',
        keys: ['Alt', 'Click pin']
      },
      { id: 'flow.wireRemove', label: 'Remove a group instead', keys: ['Alt', 'Release'] }
    ]
  },
  {
    label: 'Edit',
    items: [
      { id: 'flow.edit', label: 'Edit a value or a name', keys: ['Double-click'] },
      { id: 'flow.enter', label: 'Go into a card, then edit', keys: ['Enter'] },
      { id: 'flow.rename', label: 'Edit the name', keys: ['F2'] },
      { id: 'flow.nextValue', label: 'Go to the next value', keys: ['Tab'] },
      { id: 'flow.copy', label: 'Copy', keybind: FLOW_KEYBINDS.copy },
      { id: 'flow.paste', label: 'Paste at the pointer', keybind: FLOW_KEYBINDS.paste },
      { id: 'flow.duplicate', label: 'Duplicate', keybind: FLOW_KEYBINDS.duplicate },
      { id: 'flow.delete', label: 'Delete', keybind: FLOW_KEYBINDS.delete }
    ]
  },
  {
    label: 'Select and move',
    items: [
      { id: 'flow.marquee', label: 'Select an area', keys: ['Drag'] },
      { id: 'flow.selectAll', label: 'Select everything', keybind: FLOW_KEYBINDS.selectAll },
      { id: 'flow.navigate', label: 'Go to the next card', keys: ['Arrow keys'] },
      { id: 'flow.clearSelection', label: 'Cancel, or select nothing', keys: ['Esc'] },
      { id: 'flow.freeDrag', label: 'Move without snapping', keys: ['Alt', 'Drag'] },
      { id: 'flow.nudge', label: 'Move by a pixel', keys: ['Alt', 'Arrow keys'] },
      { id: 'flow.nudgeLarge', label: 'Move by 10 pixels', keys: ['Alt', 'Shift', 'Arrow keys'] }
    ]
  },
  {
    label: 'View',
    items: [
      { id: 'flow.pan', label: 'Move the canvas', keys: ['Right-drag'] },
      { id: 'flow.pinch', label: 'Zoom at the pointer', keys: ['Pinch'] },
      { id: 'flow.search', label: 'Find a card', keybind: FLOW_KEYBINDS.search },
      {
        id: 'flow.nextSearch',
        label: 'Go to the next one found',
        keybind: FLOW_KEYBINDS.nextSearch
      },
      { id: 'flow.fit', label: 'Show everything', keybind: FLOW_KEYBINDS.fitView },
      {
        id: 'flow.fitSelection',
        label: 'Show the selection',
        keybind: FLOW_KEYBINDS.focusSelection
      },
      { id: 'flow.zoomIn', label: 'Zoom in', keybind: FLOW_KEYBINDS.zoomIn },
      { id: 'flow.zoomOut', label: 'Zoom out', keybind: FLOW_KEYBINDS.zoomOut },
      { id: 'flow.resetZoom', label: 'Zoom to 100%', keybind: FLOW_KEYBINDS.resetZoom },
      { id: 'flow.minimap', label: 'Show or hide the minimap', keybind: FLOW_KEYBINDS.minimap },
      { id: 'flow.relayout', label: 'Arrange all cards', keybind: FLOW_KEYBINDS.relayout }
    ]
  }
]
