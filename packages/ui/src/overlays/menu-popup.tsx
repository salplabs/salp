import { createContext, createSignal, onSettled, Show, untrack, useContext } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { bindLayer } from '../layer'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import type { Size } from '../primitives'
import { classes } from '../classes'
import type { MenuDensity, MenuItem } from './menu-types'
import { openPopup, type PopupAnchor, type PopupPlacement } from './place-popup'
import { usePopupContainer } from './placement'
import { createElementTypeahead, typesText } from './typeahead'
import { onViewHidden } from '../view-shown'

/** Where focus starts: keys act on an item at once, a pointer has yet to choose one. */
export type MenuFocus = 'first' | 'last' | 'menu'
/** Whether a button that comes up over an item chooses it, although it went down elsewhere. */
export type MenuRelease = (event: PointerEvent) => boolean
export type MenuDispatch = (path: readonly string[], item: MenuItem, run: () => void) => void

type MenuContextValue = {
  readonly size: Size | undefined
  readonly density: MenuDensity | undefined
  readonly onSelect: ((id: string) => void) | undefined
  readonly dispatch: MenuDispatch | undefined
  readonly choosesOnRelease: MenuRelease | undefined
  /** Closes the whole menu, submenus included. */
  close(): void
  /** The item whose submenu is open. */
  submenu(): { trigger: HTMLElement; focus: MenuFocus } | undefined
  openSubmenu(trigger: HTMLElement, focus: MenuFocus): void
  closeSubmenu(): void
  /** The pointer reached the open submenu. */
  holdSubmenu(): void
  /** Highlights an item under the pointer. */
  point(item: HTMLElement): void
}
export const MenuContext = createContext<MenuContextValue | null>(null)

export type MenuPopupProps = {
  anchor: () => PopupAnchor
  placement: PopupPlacement
  focus: MenuFocus
  ariaLabel?: string
  labelledBy?: string
  id?: string
  class?: JSX.ClassValue
  size?: Size
  density?: MenuDensity
  onSelect?: (id: string) => void
  dispatch?: MenuDispatch
  /** Only for a menu that a press opens, which can go on to an item. A context menu has none. */
  choosesOnRelease?: MenuRelease
  /** Presses here don't count as outside, like the trigger's, which closes the menu itself. */
  owner?: (target: Node) => boolean
  onClose: () => void
  /** Left and Right from a menu without a submenu there, like to the next menu of a menu bar. */
  onStep?: (direction: 1 | -1) => void
  elementRef?: (element: HTMLElement | undefined) => void
  children: JSX.Element
}

/** How long the pointer rests on an item before its submenu opens, in milliseconds. */
const OPEN_DELAY = 80
/** How long the pointer may cross other items on its way into the open submenu. */
const CROSS_DELAY = 220

const hasSubmenu = (item: HTMLElement) => item.getAttribute('aria-haspopup') === 'menu'
const isDisabled = (item: HTMLElement) => item.getAttribute('aria-disabled') === 'true'
const itemsOf = (menu: HTMLElement) =>
  [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].filter(
    item => item.closest('[role="menu"]') === menu
  )

/** An open menu in the browser's top layer. It exists only while it is open. */
export function MenuPopup(props: MenuPopupProps) {
  const container = usePopupContainer()
  const popup = () => <MenuLayer {...props} />
  return (
    <Show when={untrack(container)} fallback={popup()}>
      {mount => <Portal mount={mount()}>{popup()}</Portal>}
    </Show>
  )
}

function MenuLayer(props: MenuPopupProps) {
  const parent = useContext(MenuContext)
  // Popups opened inside render in place, and portaled surfaces mount here, within the menu.
  const [element, setElement] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const [submenu, setSubmenu] = createSignal<ReturnType<MenuContextValue['submenu']>>()
  let menu!: HTMLElement
  /** Such a press ends in a click of its own. */
  let pressedInside = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const focus = (item: HTMLElement | undefined) => item?.focus({ preventScroll: true })
  const context: MenuContextValue = {
    get size() {
      return props.size
    },
    get density() {
      return props.density
    },
    get onSelect() {
      return props.onSelect
    },
    get dispatch() {
      return props.dispatch
    },
    get choosesOnRelease() {
      return props.choosesOnRelease
    },
    close: () => (parent ? parent.close() : props.onClose()),
    submenu,
    openSubmenu(trigger, focus) {
      clearTimeout(timer)
      setSubmenu({ trigger, focus })
    },
    closeSubmenu() {
      clearTimeout(timer)
      setSubmenu(undefined)
    },
    holdSubmenu: () => clearTimeout(timer),
    point(item) {
      clearTimeout(timer)
      const open = submenu()?.trigger
      if (open === item) return
      const arrive = () => {
        focus(item)
        if (open) setSubmenu(undefined)
        if (hasSubmenu(item) && !isDisabled(item))
          timer = setTimeout(() => context.openSubmenu(item, 'menu'), OPEN_DELAY)
      }
      // The straight way into an open submenu can cross other items.
      if (open) timer = setTimeout(arrive, CROSS_DELAY)
      else arrive()
    }
  }

  onViewHidden(() => props.onClose())
  onSettled(() => {
    props.elementRef?.(menu)
    const close = openPopup(
      menu,
      () => untrack(() => props.anchor()),
      () => untrack(() => props.placement)
    )
    const release = bindLayer(menu, {
      // A press on the menu around a submenu is for that menu.
      modal: !parent,
      contains: target => !!props.owner?.(target),
      onDismiss: () => props.onClose()
    })
    const start = untrack(() => props.focus)
    const items = start === 'menu' ? [] : itemsOf(menu)
    focus((start === 'last' ? items.at(-1) : items[0]) ?? menu)
    return () => {
      clearTimeout(timer)
      release()
      close()
      props.elementRef?.(undefined)
    }
  })

  const find = createElementTypeahead()
  const keydown = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    const menu = event.currentTarget
    if (event.defaultPrevented || event.isComposing) return
    // An open submenu answers its own keys.
    if ((event.target as Element).closest('[role="menu"]') !== menu) return
    const items = itemsOf(menu)
    const index = items.indexOf(document.activeElement as HTMLElement)
    const current = items[index]
    const go = (item: HTMLElement | undefined) => {
      context.closeSubmenu()
      focus(item)
      item?.scrollIntoView({ block: 'nearest' })
    }
    const sideways = event.key === 'ArrowRight' || event.key === 'ArrowLeft'
    const forward =
      sideways && (event.key === 'ArrowRight') !== (getComputedStyle(menu).direction === 'rtl')
    if (event.key === 'ArrowDown') go(items[(index + 1) % items.length])
    else if (event.key === 'ArrowUp') go(items.at(Math.max(index, 0) - 1))
    else if (event.key === 'Home') go(items[0])
    else if (event.key === 'End') go(items.at(-1))
    else if (event.key === 'Tab') context.close()
    else if (event.key === 'Enter' || event.key === ' ') {
      if (event.repeat) event.preventDefault()
      else current?.click()
    } else if (sideways) {
      if (forward && current && hasSubmenu(current)) {
        if (!isDisabled(current)) context.openSubmenu(current, 'first')
      } else if (!forward && parent) {
        focus(parent.submenu()?.trigger)
        parent.closeSubmenu()
      } else if (props.onStep) props.onStep(forward ? 1 : -1)
      else return
    } else if (typesText(event) && items.length) {
      const item = find(items, index, event.key.toLowerCase())
      if (item) go(item)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <MenuContext value={context}>
      <OverlayMountContext value={element}>
        <div
          ref={element => {
            menu = element
            setElement(element)
          }}
          popover="manual"
          role="menu"
          data-slot="menu-content"
          id={props.id}
          tabindex="-1"
          aria-label={props.ariaLabel}
          aria-labelledby={props.ariaLabel ? undefined : props.labelledBy}
          class={classes(o.menuContent, parent && 'salp-menu-submenu', props.class)}
          data-size={props.size ?? 'sm'}
          data-density={props.density ?? 'default'}
          onPointerEnter={() => parent?.holdSubmenu()}
          onPointerDown={() => {
            pressedInside = true
          }}
          onPointerUp={event => {
            // The menu that a submenu is in has nothing to add.
            event.stopPropagation()
            if (!pressedInside && event.button === 0 && props.choosesOnRelease?.(event))
              (event.target as Element).closest<HTMLElement>('[role^="menuitem"]')?.click()
          }}
          onKeyDown={keydown}
        >
          {props.children}
        </div>
      </OverlayMountContext>
    </MenuContext>
  )
}
