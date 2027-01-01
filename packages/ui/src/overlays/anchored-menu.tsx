import { createSignal, Show } from 'solid-js'
import { MenuBody } from './context-menu'
import { afterMenuClose } from './menu-close'
import { MenuPopup } from './menu-popup'
import type { MenuHeader, MenuProps } from './menu-types'

type AnchoredMenuProps = Pick<MenuProps, 'groups' | 'onSelect' | 'size' | 'density' | 'class'> & {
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
  const defer = afterMenuClose(
    props,
    open,
    () => props.returnFocus?.(),
    item => {
      // Capture the callback before onClose can unmount the menu.
      const onSelect = props.onSelect
      props.onClose()
      if (!item) return
      item.onSelect?.()
      onSelect?.(item.id)
    }
  )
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
          dispatch={(path, closes, run) => {
            if (closes) defer(path)
            else run()
          }}
          onClose={() => setOpen(false)}
        >
          <MenuBody header={props.header} groups={props.groups} labels={props.groupLabels} />
        </MenuPopup>
      )}
    </Show>
  )
}
