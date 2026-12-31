import { createContext, createSignal, merge, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { buttonElement, type ButtonKind, type IconButtonProps } from './primitives'
import { toggleElement, type IconToggleButtonProps } from './toggle-button'
import { hintRef } from './overlays/hint'
import type { OverlayPlacement } from './overlays/types'
import { callEvent } from './events'
import { applyRest, ownProps } from './rest'
import { joinToolbar, ToolbarItems } from './toolbar-context'

type ToolbarHint = {
  /** Short visible hint, 1–3 words; `label` stays the full accessible name. */
  tooltip?: string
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
    get ref() {
      return [attributes.ref, consumer.ref]
    },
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

export type ToolbarProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role' | 'aria-label'> & {
  ariaLabel: string
  orientation?: 'horizontal' | 'vertical'
}

const TOOLBAR_PROPS = ownProps('ariaLabel', 'orientation', 'children', 'onKeyDown', 'onFocusIn')

/** One tab stop for a row of actions; arrow keys, Home and End move between its buttons and toggles. */
export function Toolbar(props: ToolbarProps) {
  const [stop, setStop] = createSignal<Element>()
  const items = () => [...root.querySelectorAll<HTMLElement>('[data-toolbar-item]')]
  // Not the signal: buttons that mount together must see who came first before the next flush.
  let current: Element | undefined
  const moveStop = (element: Element | undefined) => {
    current = element
    setStop(() => element)
  }
  const toolbar: ToolbarItems = {
    stop,
    join(element) {
      if (!current) moveStop(items()[0] ?? element)
      return () => {
        if (current === element) moveStop(items().find(item => item !== element))
      }
    }
  }
  const itemOf = (event: Event) =>
    (event.target as Element).closest<HTMLElement>('[data-toolbar-item]')
  const move = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
    const item = itemOf(event)
    if (!item) return
    const vertical = untrack(() => props.orientation) === 'vertical'
    const back = vertical ? 'ArrowUp' : 'ArrowLeft'
    const forward = vertical ? 'ArrowDown' : 'ArrowRight'
    if (![back, forward, 'Home', 'End'].includes(event.key)) return
    const shown = items().filter(element => element.checkVisibility())
    let to = event.key === 'Home' ? 0 : -1
    if (event.key === back || event.key === forward) {
      const flipped = !vertical && getComputedStyle(root).direction === 'rtl'
      to = shown.indexOf(item) + ((event.key === forward) !== flipped ? 1 : -1)
    }
    event.preventDefault()
    shown.at(to % shown.length)?.focus()
  }
  const root = (
    <div
      role="toolbar"
      aria-label={props.ariaLabel}
      aria-orientation={props.orientation ?? 'horizontal'}
      data-slot="toolbar"
      onKeyDown={event => {
        callEvent(props.onKeyDown, event)
        move(event)
      }}
      onFocusIn={event => {
        callEvent(props.onFocusIn, event)
        const item = itemOf(event)
        if (item) moveStop(item)
      }}
    >
      <ToolbarItems value={toolbar}>{props.children}</ToolbarItems>
    </div>
  ) as HTMLDivElement
  applyRest(root, props, TOOLBAR_PROPS)
  return root
}

/** Resets toolbar membership for content that opens from a toolbar, like a popover's body. */
export function ToolbarBoundary(props: { children: JSX.Element }) {
  return <ToolbarItems value={null}>{props.children}</ToolbarItems>
}

export const TOOLBAR_BUTTON_PROPS = ownProps(
  ...'variant tone size label loading loadingLabel loadingIcon icon square block active class'.split(
    ' '
  ),
  ...'focusableWhenDisabled type title onClick disabled aria-disabled aria-busy aria-label'.split(
    ' '
  ),
  ...'tooltip shortcuts placement'.split(' ')
)

/** The hint of a toolbar action, for its button's `attach`. */
function toolbarHint(props: ToolbarHint & { label: string }) {
  const inherited = useContext(ToolbarTooltipPlacement)
  const hint = hintRef({
    get content() {
      return props.tooltip ?? props.label
    },
    get shortcuts() {
      return props.shortcuts
    },
    get placement() {
      return props.placement ?? inherited ?? undefined
    }
  })
  return (element: HTMLButtonElement) => {
    joinToolbar(element)
    hint(element)
  }
}

/** An icon action with the shared keyboard-accessible tooltip, without a native title. */
export function ToolbarButton(props: ToolbarButtonProps) {
  return toolbarButton(props)
}

/** The element of a toolbar action, for parts that add to it instead of wrapping it. */
export function toolbarButton(props: ToolbarButtonProps, kind?: ButtonKind) {
  return buttonElement(props, {
    iconOnly: true,
    variant: 'ghost',
    focusable: true,
    attach: toolbarHint(props),
    own: TOOLBAR_BUTTON_PROPS,
    class: 'salp-icon-button',
    ...kind
  })
}

/** Controlled toolbar selection uses the same focus, tooltip and soft active state. */
export function ToolbarToggleButton(props: ToolbarToggleButtonProps) {
  return toggleElement(props, {
    iconOnly: true,
    class: 'salp-icon-button salp-icon-toggle-button',
    focusable: true,
    attach: toolbarHint(props)
  })
}
