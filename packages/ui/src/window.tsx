import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import { Dialog, type DialogProps } from './overlays/dialog'
import { Icon } from './primitives'
import { ConfirmationDialog } from './confirmation-dialog'

export type WindowHandle = {
  /** Use the same busy and dirty guard as the window close button. */
  requestClose(): void
  /** Confirm discarding the current draft before replacing it in this window. */
  requestDiscard(action: () => void): void
}
export type WindowProps = Omit<
  DialogProps,
  'title' | 'description' | 'closeDisabled' | 'headerSeparator'
> & {
  title: string
  description?: string
  icon?: string
  contextLabel?: string
  busy?: boolean
  dirty?: boolean
  /** Primary form action, invoked by Mod+Enter within this window. */
  onPrimary?: () => void
  primaryDisabled?: boolean
  windowRef?: (handle: WindowHandle | undefined) => void
}

/** Shared application window: neutral chrome, owned modal focus and guarded form actions. */
export function Window(props: WindowProps) {
  const [confirmClose, setConfirmClose] = createSignal(false)
  const reference = createMemo(() => props.windowRef)
  let pendingDiscard: (() => void) | undefined
  let disposed = false
  const discard = (action: () => void) => {
    if (disposed || !props.open || props.busy || confirmClose()) return
    if (props.dirty) {
      pendingDiscard = action
      setConfirmClose(true)
    } else action()
  }
  const handle: WindowHandle = {
    requestClose: () => discard(() => props.onOpenChange(false)),
    requestDiscard: discard
  }
  createEffect(
    () => props.open,
    open => {
      if (!open) {
        pendingDiscard = undefined
        setConfirmClose(false)
      }
    }
  )
  onSettled(() => {
    const register = untrack(reference)
    register?.(handle)
    return () => {
      disposed = true
      pendingDiscard = undefined
      register?.(undefined)
    }
  })
  const keydown = (event: KeyboardEvent) => {
    props.onKeyDown?.(event)
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.key !== 'Enter' ||
      event.altKey ||
      event.shiftKey ||
      !(event.metaKey || event.ctrlKey)
    )
      return
    // Portalled child dialogs live inside this content's DOM tree. Their keys
    // belong to that dialog, including a pending discard confirmation.
    if (
      event.target instanceof Element &&
      event.target.closest('[role="dialog"]') !== event.currentTarget
    )
      return
    if (!props.onPrimary) return
    event.preventDefault()
    if (!disposed && props.open && !props.busy && !props.primaryDisabled && !confirmClose())
      props.onPrimary()
  }
  return (
    <Dialog
      {...props}
      size={props.size ?? 'lg'}
      title={
        <span class="flex min-w-0 items-center gap-3">
          <Show when={props.icon}>
            <span class="grid size-9 shrink-0 place-items-center rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] text-[var(--salp-text-muted)]">
              <Icon name={props.icon!} size={19} />
            </span>
          </Show>
          <span class="flex min-w-0 flex-col gap-0.5">
            <Show when={props.contextLabel}>
              <span class="text-2xs font-normal text-[var(--salp-text-dimmed)]">
                {props.contextLabel}
              </span>
            </Show>
            <span class="truncate">{props.title}</span>
          </span>
        </span>
      }
      description={props.description}
      closeLabel={props.closeLabel ?? 'Close window'}
      closeDisabled={props.busy}
      headerSeparator
      dismissible={!props.busy && props.dismissible !== false}
      onKeyDown={keydown}
      onOpenChange={open => (open ? props.onOpenChange(true) : handle.requestClose())}
    >
      {props.children}
      <ConfirmationDialog
        ticket={
          confirmClose()
            ? {
                id: 'discard-window',
                title: 'Discard your changes?',
                description: 'Your unfinished form will be cleared.',
                confirmLabel: 'Discard changes',
                danger: true
              }
            : null
        }
        pending={props.busy}
        onResolve={(_, confirmed) => {
          const run = pendingDiscard
          pendingDiscard = undefined
          setConfirmClose(false)
          if (confirmed && !disposed && props.open && !props.busy) run?.()
        }}
      />
    </Dialog>
  )
}
