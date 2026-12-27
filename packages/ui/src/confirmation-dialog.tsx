import { createEffect, createMemo, createSignal, onSettled, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Dialog } from './overlays'
import { Button } from './primitives'

export type ConfirmationTicket = {
  id: string | number
  title: string
  description?: string
  confirmLabel?: string
  danger?: boolean
}
export type ConfirmationDialogProps = {
  ticket: ConfirmationTicket | null
  pending?: boolean
  children?: JSX.Element
  onResolve: (id: string | number, confirmed: boolean) => void | Promise<void>
}

/** Resolve once after the dialog releases focus; a replaced/disposed ticket is inert. */
export function ConfirmationDialog(props: ConfirmationDialogProps) {
  const ticketId = createMemo(() => props.ticket?.id)
  const [closing, setClosing] = createSignal<string | number | undefined>(undefined)
  let decision: { id: string | number; confirmed: boolean } | undefined
  let disposed = false
  let confirmButton: HTMLButtonElement | undefined
  const choose = (confirmed: boolean) =>
    untrack(() => {
      const id = ticketId()
      if (disposed || id === undefined || decision || props.pending) return
      decision = { id, confirmed }
      setClosing(id)
    })
  createEffect(ticketId, () => {
    decision = undefined
    setClosing(undefined)
  })
  onSettled(() => () => {
    disposed = true
    decision = undefined
  })
  return (
    <Dialog
      alert
      open={!!props.ticket && closing() !== props.ticket?.id}
      onOpenChange={open => {
        if (!open) choose(false)
      }}
      title={props.ticket?.title ?? ''}
      description={props.ticket?.description}
      initialFocus={() => confirmButton}
      dismissible={!props.pending}
      onAfterClose={() => {
        const selected = decision
        decision = undefined
        if (!disposed && selected && untrack(ticketId) === selected.id)
          void props.onResolve(selected.id, selected.confirmed)
      }}
      footer={
        <div class="flex justify-end gap-2">
          <Button variant="ghost" disabled={props.pending} onClick={() => choose(false)}>
            Cancel
          </Button>
          <Button
            ref={element => {
              confirmButton = element
            }}
            variant="solid"
            tone={props.ticket?.danger ? 'danger' : 'primary'}
            // An agent needs a person's approval before it confirms a destructive action.
            data-agent-confirm={
              props.ticket?.danger ? (props.ticket.description ?? props.ticket.title) : undefined
            }
            loading={props.pending}
            onClick={() => choose(true)}
          >
            {props.ticket?.confirmLabel ?? 'Confirm'}
          </Button>
        </div>
      }
    >
      {props.children}
    </Dialog>
  )
}
