import { createEffect, onSettled, untrack } from 'solid-js'
import { resolveMenuAction } from './menu-action'
import type { MenuItem, MenuProps } from './menu-types'

/** Restore focus before resolving a closing command against the latest menu. */
export function afterMenuClose(
  props: Pick<MenuProps, 'groups' | 'disabled'>,
  open: () => boolean,
  returnFocus: () => HTMLElement | undefined,
  finish: (item: MenuItem | undefined) => void
) {
  let pending: readonly string[] | undefined
  let disposed = false
  onSettled(() => () => {
    disposed = true
    pending = undefined
  })
  const run = () =>
    untrack(() => {
      if (disposed) return
      const path = pending
      pending = undefined
      finish(path && !props.disabled ? resolveMenuAction(props.groups, path) : undefined)
    })
  restoreMenuFocus(open, returnFocus, run)
  return (path: readonly string[], keepFirst = false) => {
    if (!keepFirst || !pending) pending = path
  }
}

export function restoreMenuFocus(
  open: () => boolean,
  returnFocus: () => HTMLElement | undefined,
  finish?: () => void
) {
  createEffect(open, (isOpen, wasOpen) => {
    if (isOpen || !wasOpen) return
    const active = document.activeElement
    if (!active || active === document.body) untrack(returnFocus)?.focus({ preventScroll: true })
    if (finish) queueMicrotask(finish)
  })
}
