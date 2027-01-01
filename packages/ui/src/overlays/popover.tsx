import {
  children,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  Show,
  untrack
} from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { bindLayer } from '../layer'
import { createExitPresence } from '../motion'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import { Button } from '../button'
import { type Size } from '../appearance'
import { classes } from '../classes'
import { firstTabStop, onTabOut, trackSurface } from './focus'
import { openPopup, type PopupAnchor } from './place-popup'
import { placementSide, usePopupContainer } from './placement'
import type { OverlayPlacement, OverlayTrigger } from './types'
import { onViewHidden } from '../view-shown'

export type PopoverProps = {
  /** Bare content supports composed surfaces while retaining positioning and focus ownership. */
  variant?: 'default' | 'bare'
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Content of the default button. Use renderTrigger to supply a custom button. */
  trigger?: JSX.Element
  renderTrigger?: OverlayTrigger
  ariaLabel?: string
  title?: JSX.Element
  description?: JSX.Element
  children: JSX.Element
  placement?: OverlayPlacement
  class?: string
  modal?: boolean
  disabled?: boolean
  size?: Size
  /** Files dropped on the popover belong to the page beneath (`data-drop-through`). */
  dropThrough?: boolean
  preventOutsideClose?: boolean
  preventEscapeClose?: boolean
  /** The element to focus on open; `'none'` leaves focus where it is, such as on a canvas. */
  initialFocus?: (() => HTMLElement | undefined) | 'none'
  returnFocus?: () => HTMLElement | undefined
  onAfterClose?: () => void
  /**
   * Opens beside this, like a point on a canvas, instead of beside a trigger. A rectangle is read
   * again when someone moves or scrolls, so it can follow something that moves.
   */
  anchor?: PopupAnchor
}

/** Content beside its trigger, in the browser's top layer. It exists only while it is open. */
export function Popover(props: PopoverProps) {
  const id = `salp-popover-${createUniqueId()}`
  let trigger: HTMLElement | undefined
  // The owner can publish its state again without a change, which must not move the focus.
  const open = createMemo(() => props.open)
  const fading = createExitPresence(open)
  // A bare popover's content brings its own exit and closes when that is over.
  const present = () => (props.variant === 'bare' ? open() : fading())
  createEffect(present, shown => {
    // Runs once the content is gone, so the action sees the page without it.
    if (shown) return () => queueMicrotask(() => props.onAfterClose?.())
  })
  const attributes: JSX.ButtonHTMLAttributes<HTMLButtonElement> = {
    ref: element => {
      trigger = element
    },
    id: `${id}-trigger`,
    'aria-haspopup': 'dialog',
    get 'aria-expanded'() {
      return open() ? 'true' : 'false'
    },
    get 'aria-controls'() {
      return present() ? id : undefined
    },
    get disabled() {
      return props.disabled
    },
    onClick: event =>
      untrack(() => {
        if (!event.defaultPrevented && !props.disabled) props.onOpenChange(!props.open)
      })
  }
  const container = usePopupContainer()
  const layer = () => <PopoverLayer popover={props} open={open} id={id} trigger={() => trigger} />
  return (
    <>
      <Show when={!props.anchor}>
        {untrack(() => props.renderTrigger) ? (
          untrack(() => props.renderTrigger!)(attributes)
        ) : (
          <Button
            {...attributes}
            variant="ghost"
            size="md"
            class={o.popoverTrigger}
            aria-label={props.ariaLabel}
          >
            {props.trigger}
          </Button>
        )}
      </Show>
      <Show when={present()}>
        <Show when={untrack(container)} fallback={layer()}>
          {mount => <Portal mount={mount()}>{layer()}</Portal>}
        </Show>
      </Show>
    </>
  )
}

function PopoverLayer(own: {
  popover: PopoverProps
  open: () => boolean
  id: string
  trigger: () => HTMLElement | undefined
}) {
  const { popover: props, open, id, trigger } = untrack(() => ({ ...own }))
  // Popups opened inside render in place, and portaled surfaces mount here, within the popover.
  const [content, setContent] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  // Reading a slot makes its elements, so each is read once.
  const title = children(() => props.title)
  const description = children(() => props.description)
  let element!: HTMLDivElement
  /** Where it was opened from. A press on that decides itself whether it closes. */
  const opener = () => {
    const { anchor } = props
    return trigger() ?? (anchor instanceof Element ? anchor : undefined)
  }
  const returnFocus = () => {
    // Focus that moved on since then stays where it is.
    const active = document.activeElement
    if (active && active !== document.body && !element.contains(active)) return
    untrack(() => props.returnFocus?.() ?? trigger())?.focus({ preventScroll: true })
  }
  /** A press decides itself what it closes, and in Safari it can focus a parent of the trigger. */
  let pressing = false
  const press = () => {
    pressing = true
    setTimeout(() => {
      pressing = false
    })
  }
  /** The focus moved on, for example to the command palette that its keys opened. */
  const closeOnFocus = (event: FocusEvent) => {
    const target = event.target as Node
    if (pressing || props.modal || props.preventOutsideClose) return
    if (!element.contains(target) && !opener()?.contains(target)) props.onOpenChange(false)
  }
  onViewHidden(() => props.onOpenChange(false))
  // While it fades out it takes no keys or presses any more, and it can open again.
  createEffect(open, isOpen => {
    if (!isOpen) return
    const close = openPopup(
      element,
      () => untrack(() => props.anchor ?? trigger()),
      () => untrack(() => ({ ...placementSide(props.placement ?? 'bottom-start'), offset: 6 }))
    )
    const modal = untrack(() => !!props.modal)
    const untrackSurface = trackSurface(element, modal)
    const release = bindLayer(element, {
      modal,
      contains: target => !!untrack(opener)?.contains(target),
      onDismiss: reason => {
        if (reason === 'outside-press' ? props.preventOutsideClose : props.preventEscapeClose)
          return
        props.onOpenChange(false)
      }
    })
    const focus = untrack(() => props.initialFocus)
    if (focus !== 'none' && !element.contains(document.activeElement))
      (focus?.() ?? firstTabStop(element)).focus({ preventScroll: true })
    document.addEventListener('mousedown', press, true)
    document.addEventListener('focusin', closeOnFocus)
    return () => {
      document.removeEventListener('mousedown', press, true)
      document.removeEventListener('focusin', closeOnFocus)
      release()
      untrackSurface()
      close()
      returnFocus()
    }
  })
  return (
    <OverlayMountContext value={content}>
      <div
        ref={node => {
          element = node
          setContent(node)
        }}
        popover="manual"
        role="dialog"
        id={id}
        tabindex="-1"
        aria-modal={props.modal ? 'true' : undefined}
        aria-label={title() ? undefined : props.ariaLabel}
        aria-labelledby={title() ? `${id}-title` : props.ariaLabel ? undefined : `${id}-trigger`}
        aria-describedby={description() ? `${id}-description` : undefined}
        class={classes(
          'fixed inset-auto m-0',
          props.variant === 'bare' ? o.popoverBare : o.popover,
          props.class
        )}
        data-slot="popover-content"
        data-size={props.size ?? 'md'}
        data-closed={open() ? undefined : ''}
        data-drop-through={props.dropThrough ? '' : undefined}
        onKeyDown={event => {
          if (props.modal) return
          // Tab goes on from where the popover was opened.
          onTabOut(event, () => {
            const from = props.returnFocus?.() ?? trigger()
            if (!from) return
            from.focus({ preventScroll: true })
            if (event.shiftKey) event.preventDefault()
            props.onOpenChange(false)
          })
        }}
      >
        <div class={o.popoverHeader}>
          <Show when={title()}>
            <h2 id={`${id}-title`} class={o.popoverTitle}>
              {title()}
            </h2>
          </Show>
          <Show when={description()}>
            <p id={`${id}-description`} class={o.popoverDescription}>
              {description()}
            </p>
          </Show>
        </div>
        <div
          class={
            props.variant === 'bare' ? 'salp-popover-body min-h-0 overflow-visible' : o.popoverBody
          }
        >
          {props.children}
        </div>
      </div>
    </OverlayMountContext>
  )
}
