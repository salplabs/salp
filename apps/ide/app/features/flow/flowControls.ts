import type { ControlGroup } from '~/workbench/editorPanels/controls'
import { FLOW_SHORTCUT_GROUPS } from './flowCommandCatalog'

/** Flow shortcuts for the controls dialog; the hint API resolves keybinds against the user's bindings. */
export function flowControlGroups(): ControlGroup[] {
  return FLOW_SHORTCUT_GROUPS.map(group => ({
    label: group.label,
    rows: group.items.map(item => ({
      label: item.label,
      keys: item.keys,
      keybind: item.keybind,
      keybindId: item.id
    }))
  }))
}
