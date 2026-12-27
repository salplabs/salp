import { createContext, merge, omit, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Toolbar as UiToolbar, ToolbarButton as UiToolbarButton } from '@ui-sdk/solid/toolbar'
import { IconButton, type IconButtonProps } from './primitives'
import { IconToggleButton, type IconToggleButtonProps } from './toggle-button'
import { Tooltip } from './overlays/tooltip'
import type { OverlayPlacement } from './overlays/types'
import { callEvent } from './events'

type ToolbarHint = {
  /** Short visible hint, 1–3 words; `label` stays the full accessible name. */
  tooltip?: JSX.Element
  shortcuts?: readonly string[]
  placement?: OverlayPlacement
}
export type ToolbarButtonProps = IconButtonProps & ToolbarHint
export type ToolbarToggleButtonProps = IconToggleButtonProps & ToolbarHint

type ButtonAttributes = JSX.ButtonHTMLAttributes<HTMLButtonElement>

function chain<E extends Event>(
  consumer: JSX.EventHandlerUnion<HTMLButtonElement, E> | undefined,
  inherited: JSX.EventHandlerUnion<HTMLButtonElement, E> | undefined
): JSX.EventHandler<HTMLButtonElement, E> {
  return event => {
    callEvent(consumer, event)
    // The headless handler owns its defaultPrevented checks and close cleanup.
    callEvent(inherited, event)
  }
}

/** A tooltip and an enclosing menu/popover must both retain their trigger ref and events. */
export function mergeOverlayTriggerProps<T extends ButtonAttributes>(
  attributes: ButtonAttributes,
  consumer: T
) {
  return merge(attributes, consumer, {
    ref: [attributes.ref, consumer.ref],
    get 'aria-describedby'() {
      return (
        [attributes['aria-describedby'], consumer['aria-describedby']].filter(Boolean).join(' ') ||
        undefined
      )
    },
    get onFocus() {
      return chain(consumer.onFocus, attributes.onFocus)
    },
    get onBlur() {
      return chain(consumer.onBlur, attributes.onBlur)
    },
    get onClick() {
      return chain(consumer.onClick, attributes.onClick)
    },
    get onPointerEnter() {
      return chain(consumer.onPointerEnter, attributes.onPointerEnter)
    },
    get onPointerLeave() {
      return chain(consumer.onPointerLeave, attributes.onPointerLeave)
    },
    get onPointerDown() {
      return chain(consumer.onPointerDown, attributes.onPointerDown)
    }
  })
}

/** Default tooltip side for toolbar buttons inside a container, e.g. `right` on a rail along the left edge. */
export const ToolbarTooltipPlacement = createContext<OverlayPlacement | null>(null)

const InToolbar = createContext(false)

export type ToolbarProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role' | 'aria-label'> & {
  ariaLabel: string
  orientation?: 'horizontal' | 'vertical'
  disabled?: boolean
}

/** One tab stop for a row of actions; arrow keys move between its buttons and toggles. */
export function Toolbar(props: ToolbarProps) {
  const rest = omit(props, 'ariaLabel', 'orientation', 'disabled', 'children', 'style')
  return (
    <UiToolbar
      {...rest}
      style={props.style || undefined}
      aria-label={props.ariaLabel}
      orientation={props.orientation}
      disabled={props.disabled}
    >
      <InToolbar value={true}>{props.children}</InToolbar>
    </UiToolbar>
  )
}

/** Resets toolbar membership for content that opens from a toolbar, like a popover's body. */
export function ToolbarBoundary(props: { children: JSX.Element }) {
  return <InToolbar value={false}>{props.children}</InToolbar>
}

/** An icon action with the shared keyboard-accessible tooltip, without a native title. */
export function ToolbarButton(props: ToolbarButtonProps) {
  const rest = omit(props, 'tooltip', 'shortcuts', 'placement', 'title')
  const inherited = useContext(ToolbarTooltipPlacement)
  const inToolbar = useContext(InToolbar)
  const button = (attributes: ButtonAttributes) => (
    <IconButton
      {...mergeOverlayTriggerProps(attributes, rest)}
      variant={props.variant ?? 'ghost'}
    />
  )
  return (
    <Tooltip
      content={props.tooltip ?? props.label}
      shortcuts={props.shortcuts}
      placement={props.placement ?? inherited ?? undefined}
      trigger={attributes =>
        inToolbar ? (
          <UiToolbarButton
            {...(attributes as Omit<ButtonAttributes, 'style'>)}
            disabled={Boolean(props.disabled)}
            render={toolbarAttributes => button(toolbarAttributes as ButtonAttributes)}
          />
        ) : (
          button(attributes)
        )
      }
    />
  )
}

/** Controlled toolbar selection uses the same focus, tooltip and soft active state. */
export function ToolbarToggleButton(props: ToolbarToggleButtonProps) {
  const rest = omit(props, 'tooltip', 'shortcuts', 'placement', 'title')
  const inherited = useContext(ToolbarTooltipPlacement)
  return (
    <Tooltip
      content={props.tooltip ?? props.label}
      shortcuts={props.shortcuts}
      placement={props.placement ?? inherited ?? undefined}
      trigger={attributes => (
        <IconToggleButton
          {...mergeOverlayTriggerProps(attributes, rest)}
          variant={props.variant ?? 'ghost'}
        />
      )}
    />
  )
}
