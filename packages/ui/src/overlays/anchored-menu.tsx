import { createEffect, createSignal, onSettled, untrack } from 'solid-js'
import { createMenuController, Menu as UiMenu, MenuContent } from '@ui-sdk/solid/menu'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import { MenuBody } from './context-menu'
import { resolveMenuAction } from './menu-action'
import { usePopupContainer } from './placement'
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
  const container = usePopupContainer()
  const [content, setContent] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const controller = createMenuController()
  let pending: readonly string[] | undefined
  let disposed = false
  onSettled(() => () => {
    disposed = true
    pending = undefined
  })
  createEffect(
    () => props.at,
    at => {
      if (!at) controller.close()
      else void controller.open({ anchor: { x: at.x, y: at.y }, focus: 'first' })
    }
  )
  const dispatch = (path: readonly string[], item: MenuItem, run: () => void) => {
    if (item.closeOnSelect ?? ((path.length === 1 && item.quick) || item.checked === undefined))
      pending = [...path]
    else run()
  }
  return (
    <UiMenu
      controller={controller}
      container={container()}
      onOpenChangeComplete={open => {
        if (open) return
        const path = pending
        pending = undefined
        const active = document.activeElement
        if (!active || active === document.body || content()?.contains(active))
          props.returnFocus?.()?.focus({ preventScroll: true })
        // Read before onClose, which may unmount the menu with its descriptors.
        const item = path ? untrack(() => resolveMenuAction(props.groups, path)) : undefined
        const onSelect = props.onSelect
        queueMicrotask(() => {
          if (!disposed) props.onClose()
          if (!item) return
          item.onSelect?.()
          onSelect?.(item.id)
        })
      }}
    >
      <OverlayMountContext value={content}>
        <MenuContent
          ref={setContent}
          side="bottom"
          align="start"
          sideOffset={2}
          collisionPadding={8}
          class={`${o.menuContent} ${props.class ?? ''}`}
          data-size={props.size ?? 'sm'}
          data-density={props.density ?? 'default'}
          aria-label={props.ariaLabel}
          finalFocus="none"
        >
          <MenuBody
            header={props.header}
            groups={props.groups}
            labels={props.groupLabels}
            size={props.size}
            density={props.density}
            onSelect={props.onSelect}
            dispatch={dispatch}
          />
        </MenuContent>
      </OverlayMountContext>
    </UiMenu>
  )
}
