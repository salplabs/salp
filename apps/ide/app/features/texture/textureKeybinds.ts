import type { ActionKeybind } from '~/shell/actions/actions'

/** Shared by the texture actions and the controls dialog. */
export const TEXTURE_KEYBINDS = {
  copy: { key: 'c', primary: true },
  cut: { key: 'x', primary: true },
  paste: { key: 'v', primary: true },
  selectAll: { key: 'a', primary: true },
  swapColors: { key: 'x' }
} as const satisfies Record<string, ActionKeybind>
