import { createContext, omit, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Menubar } from '@ui-sdk/solid/menubar'
import type { MenuDensity } from './overlays/menu-types'
import { classes } from './classes'

type MenuGroupContextValue = { density: () => MenuDensity }
const MenuGroupContext = createContext<MenuGroupContextValue | null>(null)
/** Internal connection used by Menu for the group's density. */
export const useMenuGroup = () => useContext(MenuGroupContext)

export type MenuGroupProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role' | 'aria-label'> & {
  ariaLabel: string
  /** Arrow navigation wraps by default. */
  loop?: boolean
  density?: MenuDensity
}

/** ui-sdk's menubar: one tab stop, arrow keys between menus, hover to switch while one is open. */
export function MenuGroup(props: MenuGroupProps) {
  const rest = omit(props, 'children', 'class', 'ariaLabel', 'loop', 'density', 'style')
  return (
    <MenuGroupContext value={{ density: () => props.density ?? 'default' }}>
      <Menubar
        {...rest}
        style={props.style || undefined}
        aria-label={props.ariaLabel}
        loop={props.loop ?? true}
        data-density={props.density ?? 'default'}
        class={classes('salp-menu-group flex items-center gap-0.5', props.class)}
      >
        {props.children}
      </Menubar>
    </MenuGroupContext>
  )
}
