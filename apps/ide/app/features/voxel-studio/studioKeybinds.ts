import type { ActionKeybind } from '~/shell/actions/actions'

/** Shared by the studio actions and the controls dialog. */
export const STUDIO_KEYBINDS = {
  frameSelection: { key: 'f' },
  frameAll: { key: 'h' }
} as const satisfies Record<string, ActionKeybind>
