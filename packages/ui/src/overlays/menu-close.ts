import { createEffect, untrack } from 'solid-js'

/**
 * What follows a menu that closed: focus goes back to where it was opened from, unless it moved
 * on already, and then `finish` runs, so a chosen command can move it again.
 */
export function afterMenuClose(
  open: () => boolean,
  returnFocus: () => HTMLElement | undefined,
  finish: () => void
) {
  createEffect(open, (isOpen, wasOpen) => {
    if (isOpen || !wasOpen) return
    const active = document.activeElement
    if (!active || active === document.body) untrack(returnFocus)?.focus({ preventScroll: true })
    queueMicrotask(finish)
  })
}
