import { omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'

export function Sidebar(props: JSX.HTMLAttributes<HTMLElement>) {
  const rest = omit(props, 'class', 'children')
  return (
    <aside {...rest} data-slot="root" class={classes(layoutStyles.SIDEBAR, props.class)}>
      {props.children}
    </aside>
  )
}
