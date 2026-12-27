import { createSignal, createUniqueId, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { VirtualAnchor } from '@ui-sdk/core'
import {
  Popover as UiPopover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger
} from '@ui-sdk/solid/popover'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import { ButtonFrame, type Size } from '../primitives'
import { placementSide, usePopupContainer } from './placement'
import type { OverlayPlacement, OverlayTrigger } from './types'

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
   * Opens beside this element, like a point on a canvas, instead of beside a trigger.
   * A rectangle is read again on every check, so it can follow something that moves.
   */
  anchor?: HTMLElement | VirtualAnchor
}

/** ui-sdk's popover: top-layer content beside its trigger, with focus and dismissal handled. */
export function Popover(props: PopoverProps) {
  // Popups opened inside render in place, and portaled surfaces mount here, within the popover.
  const [contentElement, setContentElement] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const position = () => placementSide(props.placement ?? 'bottom-start')
  const container = usePopupContainer()
  // Without a title ui-sdk names the popover after its trigger; an explicit label wins.
  const labelId = `salp-popover-${createUniqueId()}-label`
  return (
    <UiPopover
      container={container()}
      open={props.open}
      modal={props.modal}
      onOpenChange={(open, details) => {
        if (
          !open &&
          ((details.reason === 'outside-press' && props.preventOutsideClose) ||
            (details.reason === 'escape-key' && props.preventEscapeClose))
        )
          return details.cancel()
        if (open && props.disabled) return details.cancel()
        props.onOpenChange(open)
      }}
      onOpenChangeComplete={open => {
        if (open) return
        // Callers close it through `open`; return focus before their after-close action runs.
        const content = contentElement()
        if (content?.contains(document.activeElement)) {
          const target =
            props.returnFocus?.() ??
            document.querySelector<HTMLElement>(`[aria-controls="${content.id}"]`)
          target?.focus({ preventScroll: true })
        }
        // After ui-sdk unmounts the content, so the action sees the page without it.
        queueMicrotask(() => props.onAfterClose?.())
      }}
    >
      <Show when={!props.anchor}>
        <PopoverTrigger
          disabled={props.disabled}
          render={attributes =>
            props.renderTrigger ? (
              props.renderTrigger(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)
            ) : (
              <ButtonFrame
                {...(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)}
                variant="ghost"
                size="md"
                class={o.popoverTrigger}
                aria-label={props.ariaLabel}
              >
                {props.trigger}
              </ButtonFrame>
            )
          }
        />
      </Show>
      <OverlayMountContext value={contentElement}>
        <PopoverContent
          ref={setContentElement}
          anchor={props.anchor}
          side={position().side}
          align={position().align}
          sideOffset={6}
          collisionPadding={8}
          class={`${props.variant === 'bare' ? o.popoverBare : o.popover} ${props.class ?? ''}`}
          data-size={props.size ?? 'md'}
          data-drop-through={props.dropThrough ? '' : undefined}
          aria-labelledby={props.ariaLabel && !props.title ? labelId : undefined}
          initialFocus={untrack(() => {
            const focus = props.initialFocus
            return focus === 'none' ? 'none' : focus ? () => focus() : 'auto'
          })}
          finalFocus={untrack(() => props.returnFocus) ? () => props.returnFocus?.() : undefined}
        >
          <Show when={props.ariaLabel && !props.title}>
            <span id={labelId} class="sr-only">
              {props.ariaLabel}
            </span>
          </Show>
          <div class={o.popoverHeader}>
            <Show when={props.title}>
              {title => <PopoverTitle class={o.popoverTitle}>{title()}</PopoverTitle>}
            </Show>
            <Show when={props.description}>
              {description => (
                <PopoverDescription class={o.popoverDescription}>
                  {description()}
                </PopoverDescription>
              )}
            </Show>
          </div>
          <div
            class={
              props.variant === 'bare'
                ? 'salp-popover-body min-h-0 overflow-visible'
                : o.popoverBody
            }
          >
            {props.children}
          </div>
        </PopoverContent>
      </OverlayMountContext>
    </UiPopover>
  )
}
