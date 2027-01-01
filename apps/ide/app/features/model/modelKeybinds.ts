import type { ActionKeybind } from '~/shell/actions/actions'

/** Shared by the model actions and the controls dialog. */
export const MODEL_KEYBINDS = {
  move: { key: 'w' },
  rotate: { key: 'e' },
  scale: { key: 'r' },
  duplicate: { key: 'd', primary: true }
} as const satisfies Record<string, ActionKeybind>
