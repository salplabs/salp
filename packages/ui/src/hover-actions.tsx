import { createContext, useContext, type ParentProps } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { classes } from './classes'

/** Class for a region (panel, sidebar section, standalone header) whose hover or focus reveals its actions. */
export const HOVER_SCOPE_CLASS = 'salp-hover-scope'

/** Class for an element that hides with its scope; {@link HoverActions} applies it. Put it on a wrapper rather than
 * a button so a disabled control's own opacity cannot override the hidden state. */
export const HOVER_ACTIONS_CLASS = 'salp-hover-actions'

const HoverScopeContext = createContext(false)

/** Tell descendant headers that an enclosing element already carries {@link HOVER_SCOPE_CLASS}. */
export function HoverScope(props: ParentProps) {
  return <HoverScopeContext value={true}>{props.children}</HoverScopeContext>
}

/** Whether an enclosing component owns the hover scope; headers become their own scope otherwise. */
export function useInHoverScope(): boolean {
  return useContext(HoverScopeContext)
}

/**
 * Contextual actions that show only while their nearest hover scope is hovered or holds focus.
 * Touch devices, open menus and pressed toggles always show them. Outside any scope they always show.
 */
export function HoverActions(props: {
  /** Keep the actions shown regardless of hover, e.g. for a primary control. */
  visible?: boolean
  class?: JSX.ClassValue
  children?: JSX.Element
}) {
  return (
    <span
      class={classes(HOVER_ACTIONS_CLASS, 'flex shrink-0 items-center', props.class)}
      data-visible={props.visible ? '' : undefined}
    >
      {props.children}
    </span>
  )
}
