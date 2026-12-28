import { createEffect, createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as UiAlertDialog from '@ui-sdk/solid/alert-dialog'
import * as UiDialog from '@ui-sdk/solid/dialog'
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

const dialogParts = {
  Root: UiDialog.Dialog,
  Backdrop: UiDialog.DialogBackdrop,
  Content: UiDialog.DialogContent,
  Title: UiDialog.DialogTitle,
  Description: UiDialog.DialogDescription,
  Close: UiDialog.DialogClose
}
const alertParts = {
  Root: UiAlertDialog.AlertDialog,
  Backdrop: UiAlertDialog.AlertDialogBackdrop,
  Content: UiAlertDialog.AlertDialogContent,
  Title: UiAlertDialog.AlertDialogTitle,
  Description: UiAlertDialog.AlertDialogDescription,
  Close: UiAlertDialog.AlertDialogClose
} as unknown as typeof dialogParts

/** ui-sdk's dialog: top layer, focus trap, Escape and outside dismissal, focus return; or beside the page with `modal={false}`. */
export function Dialog(props: DialogProps) {
  const P = untrack(() => props.alert) ? alertParts : dialogParts
  // Popups opened inside render in place, and portaled surfaces mount here, within the modal.
  const [contentElement, setContentElement] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const refuses = () => props.dismissible === false
  let previousFocus: HTMLElement | undefined
  createEffect(
    () => props.open,
    open => {
      if (open && document.activeElement instanceof HTMLElement)
        previousFocus = document.activeElement
    }
  )
  return (
    <P.Root
      open={props.open}
      modal={props.modal ?? true}
      dismissible={!refuses()}
      onDismissAttempt={() => props.onClosePrevented?.()}
      onOpenChange={(open, details) => {
        if (
          !open &&
          ((details.reason === 'outside-press' && props.preventOutsideClose) ||
            (details.reason === 'escape-key' && props.preventEscapeClose))
        ) {
          details.cancel()
          props.onClosePrevented?.()
          return
        }
        props.onOpenChange(open)
      }}
      onOpenChangeComplete={open => {
        if (open) return
        // Callers close it through `open`; return focus before their after-close action runs.
        // Focus the closing content dropped to the body comes back too.
        const content = contentElement()
        const active = document.activeElement
        if (!active || active === document.body || content?.contains(active)) {
          const target = props.returnFocus?.() ?? previousFocus
          if (target?.isConnected) target.focus({ preventScroll: true })
        }
        // After ui-sdk unmounts the content, so the action sees the page without it.
        queueMicrotask(() => props.onAfterClose?.())
      }}
    >
      <Show when={props.modal !== false}>
        <P.Backdrop
          class={o.dialogOverlay}
          data-drop-through={props.dropThrough ? '' : undefined}
        />
      </Show>
      <OverlayMountContext value={contentElement}>
        <P.Content
          ref={setContentElement}
          class={`${o.dialog} ${props.class ?? ''}`}
          data-size={props.size ?? 'md'}
          data-drop-through={props.dropThrough ? '' : undefined}
          style={props.style}
          onKeyDown={(event: KeyboardEvent) => props.onKeyDown?.(event)}
          initialFocus={untrack(() => props.initialFocus) ? () => props.initialFocus?.() : 'auto'}
          finalFocus={untrack(() => props.returnFocus) ? () => props.returnFocus?.() : undefined}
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
              <P.Title class={o.dialogTitle}>{props.title}</P.Title>
              <Show when={props.description}>
                {description => (
                  <P.Description class={o.dialogDescription}>{description()}</P.Description>
                )}
              </Show>
            </div>
            <Show when={props.headerActions}>
              {actions => <div class={o.dialogActions}>{actions()}</div>}
            </Show>
            <Show when={!props.hideClose}>
              <P.Close
                class={o.dialogClose}
                disabled={props.closeDisabled}
                aria-label={props.closeLabel ?? 'Close dialog'}
              >
                <Icon name="x" />
              </P.Close>
            </Show>
          </div>
          <Show when={props.headerSeparator}>
            <Divider decorative spacing="none" />
          </Show>
          <div class={o.dialogBody} data-padding={props.bodyPadding === false ? 'none' : undefined}>
            {props.children}
          </div>
          <Show when={props.footer}>{footer => <div class={o.dialogFooter}>{footer()}</div>}</Show>
        </P.Content>
      </OverlayMountContext>
    </P.Root>
  )
}
