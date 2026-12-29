import { createContext, createSignal, onSettled, Show, untrack, useContext } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { bindLayer } from '../layer'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import type { Size } from '../primitives'
import { classes } from '../classes'
import type { MenuDensity, MenuItem } from './menu-types'
import { placePopup, type PopupAnchor, type PopupPlacement } from './place-popup'
import { usePopupContainer } from './placement'

/** Where focus starts: keys act on an item at once, a pointer has yet to choose one. */
export type MenuFocus = 'first' | 'last' | 'menu'
export type MenuDispatch = (path: readonly string[], item: MenuItem, run: () => void) => void

type MenuContextValue = {
  readonly size: Size | undefined
  readonly density: MenuDensity | undefined
  readonly onSelect: ((id: string) => void) | undefined
  readonly dispatch: MenuDispatch | undefined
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
/** A pause this long starts a new word when typing to find an item. */
const TYPING_PAUSE = 500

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
  let timer: ReturnType<typeof setTimeout> | undefined
  let typed = ''
  let typedAt = 0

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

  onSettled(() => {
    props.elementRef?.(menu)
    menu.showPopover()
    const place = () => untrack(() => placePopup(menu, props.anchor(), props.placement))
    place()
    const release = bindLayer(menu, {
      modal: true,
      contains: target => !!props.owner?.(target),
      onDismiss: () => props.onClose()
    })
    const start = untrack(() => props.focus)
    const items = start === 'menu' ? [] : itemsOf(menu)
    focus((start === 'last' ? items.at(-1) : items[0]) ?? menu)
    window.addEventListener('resize', place)
    // Scrolling moves the anchor, unless it is this menu that scrolls.
    const scrolled = (event: Event) => {
      if (!(event.target instanceof Node) || !menu.contains(event.target)) place()
    }
    document.addEventListener('scroll', scrolled, { capture: true, passive: true })
    return () => {
      clearTimeout(timer)
      release()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', scrolled, { capture: true })
      props.elementRef?.(undefined)
    }
  })

  const find = (items: readonly HTMLElement[], index: number, letter: string) => {
    const now = performance.now()
    typed = now - typedAt > TYPING_PAUSE ? letter : typed + letter
    typedAt = now
    // The same letter again goes to the next item that starts with it.
    const text = [...typed].every(other => other === typed[0]) ? typed[0]! : typed
    const from = text.length > 1 ? index : index + 1
    for (let step = 0; step < items.length; step++) {
      const item = items[(Math.max(from, 0) + step) % items.length]!
      const name = item.getAttribute('aria-label') ?? item.textContent
      if (name.trim().toLowerCase().startsWith(text)) return item
    }
  }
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
    } else if (
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      items.length
    ) {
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
          onKeyDown={keydown}
        >
          {props.children}
        </div>
      </OverlayMountContext>
    </MenuContext>
  )
}
