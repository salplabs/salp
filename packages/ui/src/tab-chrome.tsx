import { createContext, Show, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { buttonElement, LOOK_PROPS, type ButtonProps } from './primitives'
import { callEvent } from './events'
import { hintRef } from './overlays/hint'
import { applyRest, ownProps } from './rest'
import { tabStyles as t } from './tabs.styles'
import { classes } from './classes'

export const TabActionContext = createContext<{ disabled: () => boolean } | null>(null)

const TAB_LABEL_PROPS = ownProps('class', 'children', 'preview', 'fade')

export function TabLabel(
  props: JSX.HTMLAttributes<HTMLSpanElement> & {
    preview?: boolean
    /** Fades its end on hover, below a control that shows then. */ fade?: boolean
  }
) {
  const element = (
    <span
      data-preview={props.preview || undefined}
      data-fade={props.fade ? '' : undefined}
      class={classes(t.label, props.class)}
    >
      {props.children}
    </span>
  ) as HTMLSpanElement
  applyRest(element, props, TAB_LABEL_PROPS)
  return element
}

const TAB_ACTION_PROPS = ownProps(
  ...LOOK_PROPS,
  'tooltip',
  'shortcuts',
  'disabled',
  'aria-disabled',
  'onPointerDown',
  'onMouseDown',
  'onClick',
  'onDblClick'
)

type OnButton<E extends Event> = E & { currentTarget: HTMLButtonElement }

/** A hinted icon action does not select or drag its parent tab. */
export function TabAction(
  props: Omit<ButtonProps, 'label'> & {
    label: string
    /** Short visible hint; `label` stays the full accessible name. */ tooltip?: string
    shortcuts?: readonly string[]
  }
) {
  const tab = useContext(TabActionContext)
  const isDisabled = () => !!tab?.disabled()
  const hint = hintRef({
    get content() {
      return props.tooltip ?? props.label
    },
    get shortcuts() {
      return props.shortcuts
    },
    // A trigger whose popup is open would only cover that popup with its own hint.
    get disabled() {
      return (
        props.disabled || isDisabled() || props.loading || String(props['aria-expanded']) === 'true'
      )
    }
  })
  return buttonElement(props, {
    iconOnly: true,
    variant: 'ghost',
    size: 'xs',
    class: `salp-icon-button ${t.action}`,
    focusable: true,
    disabled: isDisabled,
    own: TAB_ACTION_PROPS,
    attach(element) {
      hint(element)
      element.addEventListener('pointerdown', event => {
        event.stopPropagation()
        event.preventDefault()
        callEvent(props.onPointerDown, event as OnButton<PointerEvent>)
      })
      element.addEventListener('mousedown', event => {
        event.stopPropagation()
        event.preventDefault()
        callEvent(props.onMouseDown, event as OnButton<MouseEvent>)
      })
      element.addEventListener('dblclick', event => {
        event.stopPropagation()
        callEvent(props.onDblClick, event as OnButton<MouseEvent>)
      })
    },
    press(event) {
      event.stopPropagation()
      callEvent(props.onClick, event as OnButton<MouseEvent>)
    }
  })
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
