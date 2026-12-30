import { createContext, createMemo, createSignal, omit, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { MenuFocus } from './overlays/menu-popup'
import type { MenuDensity } from './overlays/menu-types'
import { classes } from './classes'

/** What a menu bar needs from each of its menus. */
export type GroupedMenu = {
  trigger(): HTMLElement | undefined
  open(): boolean
  disabled(): boolean
  setOpen(open: boolean, focus?: MenuFocus): void
}
type MenuGroupContextValue = {
  density: () => MenuDensity
  /** The trigger that Tab reaches: the one used last, or the first. */
  entry: () => HTMLElement | undefined
  join: (menu: GroupedMenu) => () => void
  contains: (target: Node) => boolean
  /** Called by a menu that opens: only one is open at a time. */
  opening: (menu: GroupedMenu) => void
  /** While a menu is open, the pointer moves it to the trigger it reaches. */
  hover: (menu: GroupedMenu) => void
  /** Moves an open menu to the one beside it. */
  step: (menu: GroupedMenu, direction: 1 | -1) => void
}
const MenuGroupContext = createContext<MenuGroupContextValue | null>(null)
/** Internal connection used by Menu. */
export const useMenuGroup = () => useContext(MenuGroupContext)

export type MenuGroupProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role' | 'aria-label'> & {
  ariaLabel: string
  /** Arrow navigation wraps by default. */
  loop?: boolean
  density?: MenuDensity
}

/** A menu bar: one tab stop, arrow keys between menus, hover to switch while one is open. */
export function MenuGroup(props: MenuGroupProps) {
  const rest = omit(props, 'children', 'class', 'ariaLabel', 'loop', 'density')
  const [menus, setMenus] = createSignal<readonly GroupedMenu[]>([])
  const [used, setUsed] = createSignal<HTMLElement>()
  let bar!: HTMLDivElement
  const entry = createMemo(() => {
    const triggers = menus().map(menu => menu.trigger())
    return triggers.find(trigger => trigger && trigger === used()) ?? triggers[0]
  })
  const inOrder = () =>
    [...untrack(menus)].sort((a, b) =>
      a.trigger()!.compareDocumentPosition(b.trigger()!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    )
  const beside = (list: readonly GroupedMenu[], menu: GroupedMenu, direction: 1 | -1) => {
    const next = list.indexOf(menu) + direction
    return props.loop === false ? list[next] : list.at(next % list.length)
  }
  const context: MenuGroupContextValue = {
    density: () => props.density ?? 'default',
    entry,
    join(menu) {
      setMenus(menus => [...menus, menu])
      return () => setMenus(menus => menus.filter(other => other !== menu))
    },
    contains: target => bar.contains(target),
    opening(menu) {
      for (const other of untrack(menus)) if (other !== menu) other.setOpen(false)
    },
    hover(menu) {
      if (untrack(menus).some(other => other.open())) menu.setOpen(true)
    },
    step(menu, direction) {
      const next = beside(
        inOrder().filter(other => other === menu || !other.disabled()),
        menu,
        direction
      )
      if (next && next !== menu) next.setOpen(true, 'first')
    }
  }
  return (
    <MenuGroupContext value={context}>
      <div
        {...rest}
        ref={element => {
          bar = element
        }}
        role="menubar"
        aria-label={props.ariaLabel}
        data-density={props.density ?? 'default'}
        class={classes('salp-menu-group flex items-center gap-0.5', props.class)}
        onFocusIn={event => {
          const target = event.target as HTMLElement
          if (untrack(menus).some(menu => menu.trigger() === target)) setUsed(target)
        }}
        onKeyDown={event => {
          const list = inOrder()
          const current = list.find(menu => menu.trigger() === event.target)
          if (!current || event.defaultPrevented) return
          const rtl = () => getComputedStyle(bar).direction === 'rtl'
          let next: GroupedMenu | undefined
          if (event.key === 'Home') next = list[0]
          else if (event.key === 'End') next = list.at(-1)
          else if (event.key === 'ArrowRight') next = beside(list, current, rtl() ? -1 : 1)
          else if (event.key === 'ArrowLeft') next = beside(list, current, rtl() ? 1 : -1)
          else return
          event.preventDefault()
          next?.trigger()?.focus()
        }}
      >
        {props.children}
      </div>
    </MenuGroupContext>
  )
}
