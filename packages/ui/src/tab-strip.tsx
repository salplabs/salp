import { children, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { tabStyles as t } from './tabs.styles'
import { classes } from './classes'
import { TabScrollbar } from './tab-scrollbar'

export type TabStripProps = JSX.HTMLAttributes<HTMLDivElement> & {
  focused?: boolean
  actions?: JSX.Element
}
/** Browser-style strip surface; its selected tab joins the content surface below. */
export function TabStrip(props: TabStripProps) {
  const actions = children(() => props.actions)
  const rest = omit(props, 'focused', 'actions', 'children', 'class')
  return (
    <div
      {...rest}
      class={classes(t.strip, props.class)}
      data-focused={props.focused ? '' : undefined}
    >
      {props.children}
      <TabScrollbar />
      {actions() != null && (
        <div class={t.stripActions} data-slot="strip-actions">
          {actions()}
        </div>
      )}
    </div>
  )
}
