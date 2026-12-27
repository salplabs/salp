import type { ActionKeybind } from '~/utils/actions'

export const HISTORY_KEYBINDS = {
  undo: { key: 'z', primary: true },
  redo: { key: 'z', primary: true, shift: true }
} as const satisfies Record<string, ActionKeybind>
