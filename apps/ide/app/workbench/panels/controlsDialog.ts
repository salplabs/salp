import { createSignal } from '@solidjs/signals'

/** Open state of the footer's "Keyboard and mouse" dialog, shared with its toggle action. */
const [open, setOpen] = createSignal(false)

export const controlsDialog = {
  isOpen: () => open(),
  set: (value: boolean): void => {
    setOpen(value)
  },
  toggle: (): void => {
    setOpen(!open())
  }
}
