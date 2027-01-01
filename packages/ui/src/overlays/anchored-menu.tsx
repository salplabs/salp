import { createSignal, onSettled, Show, untrack } from 'solid-js'
import { MenuBody } from './context-menu'
import { resolveMenuAction } from './menu-action'
import { afterMenuClose } from './menu-close'
import { MenuPopup } from './menu-popup'
import type { MenuHeader, MenuItem, MenuProps } from './menu-types'

export type AnchoredMenuProps = Pick<
  MenuProps,
  'groups' | 'onSelect' | 'size' | 'density' | 'class'
> & {
  ariaLabel: string
  header?: MenuHeader
  /** A name above each group, by its index in `groups`. */
  groupLabels?: readonly (string | undefined)[]
  /** Where the menu opens, like the caret; `null` keeps it closed. */
  at: { x: number; y: number } | null
  /** Runs once the menu has closed for any reason, before a chosen item. */
  onClose: () => void
  /** Where focus goes back to, like the editor that asked for the menu. */
  returnFocus?: () => HTMLElement | undefined
}

/**
 * A menu opened from code at a point instead of from a trigger, styled like a context menu.
 * It focuses its first item, and a chosen item runs after the menu closes and `onClose` ran.
 */
export function AnchoredMenu(props: AnchoredMenuProps) {
  const [open, setOpen] = createSignal<boolean>(() => !!props.at)
  let pending: readonly string[] | undefined
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })
  afterMenuClose(
    open,
    () => props.returnFocus?.(),
    () =>
      untrack(() => {
        if (disposed) return
        const path = pending
        pending = undefined
        // Read before onClose, which may unmount the menu with its descriptors.
        const item = path && resolveMenuAction(props.groups, path)
        const onSelect = props.onSelect
        props.onClose()
        if (!item) return
        item.onSelect?.()
        onSelect?.(item.id)
      })
  )
  const dispatch = (path: readonly string[], item: MenuItem, run: () => void) => {
    if (item.closeOnSelect ?? item.checked === undefined) pending = [...path]
    else run()
  }
  return (
    <Show when={open() && props.at} keyed>
      {at => (
        <MenuPopup
          anchor={() => at}
          placement={{ side: 'bottom', align: 'start', offset: 2 }}
          focus="first"
          ariaLabel={props.ariaLabel}
          class={props.class}
          size={props.size}
          density={props.density}
          onSelect={props.onSelect}
          dispatch={dispatch}
          onClose={() => setOpen(false)}
        >
          <MenuBody header={props.header} groups={props.groups} labels={props.groupLabels} />
        </MenuPopup>
      )}
    </Show>
  )
}
