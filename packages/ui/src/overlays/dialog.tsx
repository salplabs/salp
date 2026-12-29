import { createEffect, createSignal, createUniqueId, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { bindLayer } from '../layer'
import { createExitPresence } from '../motion'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import { Icon } from '../primitives'
import { Divider } from '../layout'
import { classes } from '../classes'

export type DialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: JSX.Element
  description?: JSX.Element
  children: JSX.Element
  footer?: JSX.Element
  headerActions?: JSX.Element
  size?: 'sm' | 'md' | 'lg' | 'xl' | 'full'
  class?: string
  /** A question that needs an explicit answer, announced as an alert dialog. */
  alert?: boolean
  closeLabel?: string
  hideClose?: boolean
  closeDisabled?: boolean
  /** Compose full-window content without padding or reaching into internal selectors. */
  bodyPadding?: boolean
  headerSeparator?: boolean
  preventOutsideClose?: boolean
  preventEscapeClose?: boolean
  /** Controls outside-click and Escape dismissal. Close buttons remain explicit actions. */
  dismissible?: boolean
  onClosePrevented?: () => void
  /** Runs after the dialog has closed and released focus, allowing an action to open another modal. */
  onAfterClose?: () => void
  /** Receives bubbling keys from this dialog and its owned content. */
  onKeyDown?: (event: KeyboardEvent) => void
  initialFocus?: () => HTMLElement | undefined
  returnFocus?: () => HTMLElement | undefined
  /** Set false for a dialog beside the page: no backdrop, Tab can leave, outside presses don't close it. */
  modal?: boolean
  /** Files dropped on the dialog or its backdrop belong to the page beneath (`data-drop-through`). */
  dropThrough?: boolean
  /** Host geometry for the dialog, like a dragged offset. */
  style?: JSX.CSSProperties
  /** Lets a non-modal dialog be moved by its header. */
  onHeaderPointerDown?: (event: PointerEvent) => void
}

const FOCUSABLE =
  'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]'
const tabStops = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    element => element.tabIndex >= 0 && !element.matches(':disabled') && element.checkVisibility()
  )

/**
 * A window over the app, in the browser's top layer. The app beneath stays as it is: the backdrop
 * takes its presses and Tab stays inside. Making it `inert` would restyle every element of the app,
 * which costs half a frame each time a dialog opens or closes.
 */
export function Dialog(props: DialogProps) {
  const present = createExitPresence(() => props.open)
  createEffect(present, shown => {
    // Runs once the content is gone, so the action sees the page without it.
    if (shown) return () => queueMicrotask(() => props.onAfterClose?.())
  })
  return (
    <Show when={present()}>
      <DialogLayer {...props} />
    </Show>
  )
}

function DialogLayer(props: DialogProps) {
  const id = createUniqueId()
  const modal = untrack(() => props.modal !== false)
  // Popups opened inside render in place, and portaled surfaces mount here, within the modal.
  const [panel, setPanel] = createSignal<HTMLElement | undefined>(undefined, { ownedWrite: true })
  const opener = document.activeElement
  let layer!: HTMLDivElement

  const returnFocus = (element: HTMLElement) => {
    // Focus that moved on since then stays where it is.
    const active = document.activeElement
    if (active && active !== document.body && !element.contains(active)) return
    const target = props.returnFocus?.() ?? opener
    if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true })
  }
  const dismiss = (reason: string) => {
    if (!props.open) return
    const outside = reason === 'outside-press'
    if (outside && !modal) return
    if (
      props.dismissible === false ||
      (outside ? props.preventOutsideClose : props.preventEscapeClose)
    )
      return props.onClosePrevented?.()
    props.onOpenChange(false)
  }
  onSettled(() => {
    const element = untrack(panel)!
    layer.showPopover()
    // Not earlier: until the element is on the page, it belongs to the document of its template.
    const release = bindLayer(element, { modal, onDismiss: dismiss })
    const target =
      props.initialFocus?.() ??
      element.querySelector<HTMLElement>('[autofocus]') ??
      tabStops(element)[0] ??
      element
    if (!element.contains(document.activeElement)) target.focus({ preventScroll: true })
    return () => {
      release()
      returnFocus(element)
    }
  })
  createEffect(
    () => props.open,
    open => {
      if (!open) returnFocus(untrack(panel)!)
    },
    { defer: true }
  )
  const keepTabInside = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    if (!modal || event.key !== 'Tab' || event.defaultPrevented) return
    const stops = tabStops(event.currentTarget)
    const edge = event.shiftKey ? stops[0] : stops.at(-1)
    const active = document.activeElement
    if (stops.length && active !== edge && active !== event.currentTarget) return
    if (stops.length && active === event.currentTarget && !event.shiftKey) return
    event.preventDefault()
    ;(event.shiftKey ? stops.at(-1) : stops[0])?.focus()
  }

  return (
    <div
      ref={element => {
        layer = element
      }}
      popover="manual"
      class={o.dialogLayer}
      data-closed={props.open ? undefined : ''}
    >
      {modal && (
        <div
          class={o.dialogOverlay}
          data-slot="dialog-backdrop"
          data-closed={props.open ? undefined : ''}
          data-drop-through={props.dropThrough ? '' : undefined}
        />
      )}
      <OverlayMountContext value={panel}>
        <div
          ref={setPanel}
          role={untrack(() => props.alert) ? 'alertdialog' : 'dialog'}
          tabindex="-1"
          aria-modal={modal ? 'true' : undefined}
          aria-labelledby={`${id}-title`}
          aria-describedby={props.description ? `${id}-description` : undefined}
          class={classes(o.dialog, props.class)}
          data-slot="dialog-content"
          data-size={props.size ?? 'md'}
          data-closed={props.open ? undefined : ''}
          data-drop-through={props.dropThrough ? '' : undefined}
          style={props.style}
          onKeyDown={event => {
            props.onKeyDown?.(event)
            keepTabInside(event)
          }}
        >
          <div
            class={classes(o.dialogHeader, props.headerSeparator && 'pb-4')}
            onPointerDown={(event: PointerEvent) => {
              // The close button stays a button.
              if (!(event.target instanceof Element) || !event.target.closest('button'))
                props.onHeaderPointerDown?.(event)
            }}
          >
            <div class={o.dialogHeading}>
              <h2 id={`${id}-title`} class={o.dialogTitle}>
                {props.title}
              </h2>
              <Show when={props.description}>
                {description => (
                  <p id={`${id}-description`} class={o.dialogDescription}>
                    {description()}
                  </p>
                )}
              </Show>
            </div>
            <Show when={props.headerActions}>
              {actions => <div class={o.dialogActions}>{actions()}</div>}
            </Show>
            <Show when={!props.hideClose}>
              <button
                type="button"
                class={o.dialogClose}
                disabled={props.closeDisabled}
                aria-label={props.closeLabel ?? 'Close dialog'}
                onClick={() => props.onOpenChange(false)}
              >
                <Icon name="x" />
              </button>
            </Show>
          </div>
          <Show when={props.headerSeparator}>
            <Divider decorative spacing="none" />
          </Show>
          <div class={o.dialogBody} data-padding={props.bodyPadding === false ? 'none' : undefined}>
            {props.children}
          </div>
          <Show when={props.footer}>{footer => <div class={o.dialogFooter}>{footer()}</div>}</Show>
        </div>
      </OverlayMountContext>
    </div>
  )
}
