import type { JSX } from '@solidjs/web'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'

interface ToolbarRowProps extends JSX.HTMLAttributes<HTMLDivElement> {
  orientation?: 'horizontal' | 'vertical'
}

const TOOLBAR_ROW_PROPS = ownProps('orientation', 'class', 'children', 'role')

/** A visual row of controls in their regular tab order; use `Toolbar` for one tab stop with arrow keys. */
export function ToolbarRow(props: ToolbarRowProps) {
  const element = (
    <div
      role={props.role ?? 'group'}
      data-slot="root"
      class={classes(layoutStyles.TOOLBAR, props.class)}
      data-orientation={props.orientation ?? 'horizontal'}
    >
      {props.children}
    </div>
  )
  applyRest(element as HTMLDivElement, props, TOOLBAR_ROW_PROPS)
  return element
}
