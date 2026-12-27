import { createSignal } from '@solidjs/signals'

/** Open state of the footer's "Keyboard and mouse" dialog, shared with its toggle action. */
const open = createSignal(false)

export const controlsDialog = {
  isOpen: () => open[0](),
  set: (value: boolean): void => {
    open[1](value)
  },
  toggle: (): void => {
    open[1](!open[0]())
  }
}
