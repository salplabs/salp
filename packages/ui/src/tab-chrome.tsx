import { createContext, merge, omit, Show, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button, type ButtonProps } from './primitives'
import { callEvent } from './events'
import { Tooltip } from './overlays/tooltip'
import { mergeOverlayTriggerProps } from './toolbar'
import { tabStyles as t } from './tabs.styles'
import { classes } from './classes'

export const TabActionContext = createContext<{ disabled: () => boolean } | null>(null)

export function TabLabel(
  props: JSX.HTMLAttributes<HTMLSpanElement> & {
    preview?: boolean
    /** Fades its end on hover, below a control that shows then. */ fade?: boolean
  }
) {
  const rest = omit(props, 'class', 'children', 'preview', 'fade')
  return (
    <span
      {...rest}
      data-preview={props.preview || undefined}
      data-fade={props.fade ? '' : undefined}
      class={classes(t.label, props.class)}
    >
      {props.children}
    </span>
  )
}

/** A hinted icon action does not select or drag its parent tab. */
export function TabAction(
  props: Omit<ButtonProps, 'label'> & {
    label: string
    /** Short visible hint; `label` stays the full accessible name. */ tooltip?: string
    reveal?: 'always' | 'hover'
    shortcuts?: readonly string[]
  }
) {
  const state = useContext(TabActionContext)
  const rest = omit(
    props,
    'label',
    'tooltip',
    'class',
    'reveal',
    'shortcuts',
    'onPointerDown',
    'onMouseDown',
    'onClick',
    'onDblClick',
    'onKeyDown',
    'disabled',
    'title'
  )
  const events: JSX.ButtonHTMLAttributes<HTMLButtonElement> = {
    onPointerDown: event => {
      event.stopPropagation()
      event.preventDefault()
      callEvent(props.onPointerDown, event)
    },
    onMouseDown: event => {
      event.stopPropagation()
      event.preventDefault()
      callEvent(props.onMouseDown, event)
    },
    onClick: event => {
      event.stopPropagation()
      callEvent(props.onClick, event)
    },
    onDblClick: event => {
      event.stopPropagation()
      callEvent(props.onDblClick, event)
    },
    onKeyDown: event => {
      event.stopPropagation()
      callEvent(props.onKeyDown, event)
    }
  }
  const button = merge(rest, events)
  const disabled = () => props.disabled || state?.disabled()
  // A trigger whose popup is open would only cover that popup with its own hint.
  const expanded = () => String(props['aria-expanded']) === 'true'
  return (
    <Tooltip
      content={props.tooltip ?? props.label}
      shortcuts={props.shortcuts}
      disabled={disabled() || props.loading || expanded()}
      trigger={attributes => (
        <Button
          {...mergeOverlayTriggerProps(attributes, button)}
          square
          aria-label={props.label}
          disabled={disabled()}
          variant={props.variant ?? 'ghost'}
          size={props.size ?? 'xs'}
          class={classes(
            'salp-icon-button',
            t.action,
            props.reveal === 'hover' && t.revealAction,
            props.class
          )}
          data-tab-action=""
        />
      )}
    />
  )
}

/** Occupies the action slot until hover/focus exposes a closing action. */
export function TabStatus(props: { dirty?: boolean; label?: string; class?: JSX.ClassValue }) {
  return (
    <span class={classes(t.status, props.class)}>
      <Show when={props.dirty}>
        <span class={t.dot} role="img" aria-label={props.label ?? 'Unsaved changes'} />
      </Show>
    </span>
  )
}
