import { createEffect, createSignal, merge, onSettled, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createMenuController, Menu as UiMenu, MenuContent, MenuTrigger } from '@ui-sdk/solid/menu'
import { OverlayMountContext } from '../overlay-mount'
import { useMenuGroup } from '../menu-group'
import { ButtonFrame } from '../primitives'
import { overlayStyles as o } from '../overlays.styles'
import { MenuEntries } from './menu-entries'
import { resolveMenuAction } from './menu-action'
import { placementSide, usePopupContainer } from './placement'
import type { MenuItem, MenuProps } from './menu-types'
import { classes } from '../classes'

/** ui-sdk's menu; inside a MenuGroup it joins the group's menubar. */
export function Menu(props: MenuProps) {
  const group = useMenuGroup()
  const container = usePopupContainer()
  const density = () => props.density ?? group?.density() ?? 'default'
  const position = () => placementSide(props.placement ?? 'bottom-start')
  // Popups opened inside render in place, and portaled surfaces mount here, within the menu.
  const [contentElement, setContentElement] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const controller = createMenuController()
  let trigger: HTMLElement | undefined
  let disposed = false
  let pendingActionPath: readonly string[] | undefined
  const dispatch = (path: readonly string[], item: MenuItem, run: () => void) => {
    if (
      (group || props.deferSelection !== false) &&
      (item.closeOnSelect ?? item.checked === undefined)
    )
      pendingActionPath = [...path]
    else run()
  }
  const runPendingAction = () =>
    untrack(() => {
      const path = pendingActionPath
      pendingActionPath = undefined
      if (!path || disposed || props.disabled) return
      const item = resolveMenuAction(props.groups, path)
      item?.onSelect?.()
      if (!disposed && item) props.onSelect?.(item.id)
    })
  onSettled(() => () => {
    disposed = true
    pendingActionPath = undefined
  })
  // ui-sdk's `disabled` only stops opening; a menu that becomes unavailable closes too.
  createEffect(
    () => !!props.disabled,
    disabled => {
      if (disabled) controller.close()
    }
  )
  const triggerAttributes = (attributes: JSX.ButtonHTMLAttributes<HTMLButtonElement>) =>
    merge(attributes, {
      get class() {
        return [attributes.class, props.triggerClass]
      },
      get 'data-density'() {
        return density()
      },
      ref: [
        attributes.ref,
        (element: HTMLElement) => {
          trigger = element
        }
      ]
    })
  return (
    <UiMenu
      controller={controller}
      container={container()}
      open={props.open}
      onOpenChange={open => props.onOpenChange?.(open)}
      onOpenChangeComplete={open => {
        if (open) return
        // Closing commands run once focus is back on the trigger, so they may move it.
        const active = document.activeElement
        if (!active || active === document.body || contentElement()?.contains(active))
          trigger?.focus({ preventScroll: true })
        queueMicrotask(() => {
          runPendingAction()
          if (!disposed) props.onAfterClose?.()
        })
      }}
    >
      <MenuTrigger
        disabled={props.disabled}
        render={attributes =>
          props.renderTrigger ? (
            props.renderTrigger(
              triggerAttributes(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)
            )
          ) : (
            <ButtonFrame
              {...triggerAttributes(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)}
              variant="ghost"
              size="md"
              class={classes(o.menuTrigger, props.triggerClass)}
              aria-label={props.ariaLabel}
            >
              {props.trigger ?? props.label}
            </ButtonFrame>
          )
        }
      />
      <OverlayMountContext value={contentElement}>
        <MenuContent
          ref={setContentElement}
          side={position().side}
          align={position().align}
          sideOffset={4}
          collisionPadding={8}
          class={`${o.menuContent} ${props.class ?? ''}`}
          data-size={props.size ?? 'sm'}
          data-density={density()}
        >
          <MenuEntries
            groups={props.groups}
            size={props.size}
            density={density()}
            onSelect={props.onSelect}
            dispatch={dispatch}
          />
        </MenuContent>
      </OverlayMountContext>
    </UiMenu>
  )
}

export const DropdownMenu = Menu
