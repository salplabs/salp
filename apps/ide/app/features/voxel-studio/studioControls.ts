import type { ControlGroup } from '~/workbench/editorPanels/controls'
import { STUDIO_KEYBINDS } from './studioKeybinds'
import { STUDIO_TOOLS } from './studioToolList'

/** Keyboard and mouse reference shared by the world and structure studios. */
export function studioControlGroups(): ControlGroup[] {
  const rows = (entries: Array<[string[], string]>): ControlGroup['rows'] =>
    entries.map(([keys, label]) => ({ label, keys }))
  const frameSelection = {
    label: 'Frame selection',
    keybind: STUDIO_KEYBINDS.frameSelection,
    keybindId: 'voxel.frameSelection'
  }
  const frameAll = {
    label: 'Frame everything',
    keybind: STUDIO_KEYBINDS.frameAll,
    keybindId: 'voxel.frameAll'
  }
  return [
    {
      label: 'Camera',
      rows: rows([
        [['Right drag'], 'Look around'],
        [['W', 'A', 'S', 'D'], 'Fly'],
        [['E', 'Space'], 'Up'],
        [['Q'], 'Down'],
        [['Middle drag'], 'Orbit around pointer'],
        [['Shift', 'Middle drag'], 'Pan'],
        [['Wheel'], 'Zoom to pointer'],
        [['Wheel while looking'], 'Fly speed'],
        [['Two-finger scroll'], 'Orbit (trackpad)'],
        [['Shift', 'Scroll'], 'Pan (trackpad)'],
        [['Meta', 'Scroll'], 'Zoom (trackpad)'],
        [['Alt', 'Drag'], 'Orbit'],
        [['Alt', 'Shift', 'Drag'], 'Pan'],
        [['Num 7', '1', '3', '5'], 'Top, front, side, 3D']
      ]).concat([frameSelection, frameAll])
    },
    {
      label: 'Building',
      rows: rows([
        [['Click'], 'Use tool'],
        [['Right click'], 'Remove block'],
        [['Middle click'], 'Pick block'],
        [['1–9'], 'Hotbar slot'],
        [['[', ']'], 'Brush size'],
        [['Enter'], 'Confirm'],
        [['Escape'], 'Cancel / clear selection']
      ])
    },
    {
      label: 'Selection',
      rows: rows([
        [['Meta', 'C'], 'Copy'],
        [['Meta', 'X'], 'Cut'],
        [['Meta', 'V'], 'Paste'],
        [['Meta', 'D'], 'Duplicate'],
        [['Meta', 'F'], 'Fill'],
        [['Delete'], 'Delete blocks'],
        [['Arrows', 'PgUp', 'PgDn'], 'Move selection box'],
        [['Meta', 'Z'], 'Undo']
      ])
    },
    { label: 'Tools', rows: STUDIO_TOOLS.map(tool => ({ label: tool.label, keys: [tool.key] })) }
  ]
}
