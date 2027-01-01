import type { ActionKeybind } from '~/shell/actions/actions'

/** Shared by the particle actions and the controls dialog. */
export const PARTICLE_KEYBINDS = {
  togglePlayback: { key: 'space' },
  focus: { key: 'f' },
  reload: { key: 'r', primary: true }
} as const satisfies Record<string, ActionKeybind>
