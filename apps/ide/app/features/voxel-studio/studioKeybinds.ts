import type { ActionKeybind } from '~/utils/actions'

/** Shared by the studio actions and the controls dialog. */
export const STUDIO_KEYBINDS = {
  frameSelection: { key: 'f' },
  frameAll: { key: 'h' }
} as const satisfies Record<string, ActionKeybind>
