import { createMemo, createSignal, For, untrack } from 'solid-js'
import { Button, Dialog } from '@salplabs/ui'
import type { WorkflowChoice, WorkflowRequest } from '../contracts'

type Resolve = (id: number, choice: WorkflowChoice) => void
export function WorkflowDialogs(props: {
  requests: readonly WorkflowRequest[]
  onResolve: Resolve
}) {
  return (
    <For each={props.requests} keyed={request => request.id}>
      {request => <WorkflowDialog request={request()} onResolve={props.onResolve} />}
    </For>
  )
}
function WorkflowDialog(props: { request: WorkflowRequest; onResolve: Resolve }) {
  const [decision, setDecision] = createSignal<{ id: number; choice: WorkflowChoice } | null>(null)
  let deciding = false
  let immediateAction = false
  let sent: number | undefined
  const busy = createMemo(() => props.request.busy)
  const choose = (choice: WorkflowChoice) => {
    if (busy() || deciding || immediateAction) return
    // A failed save/discard must leave the original confirmation available for retry.
    if (props.request.staysOpen && choice !== 'cancel') {
      immediateAction = true
      try {
        props.onResolve(props.request.id, choice)
      } finally {
        // The session busy update is asynchronous across the bridge. Block another native
        // action in this turn, then let the published busy state control retry/dismissal.
        queueMicrotask(() => {
          immediateAction = false
        })
      }
      return
    }
    deciding = true
    setDecision({ id: props.request.id, choice })
  }
  const afterClose = () =>
    untrack(() => {
      const selected = decision()
      if (!selected || sent === selected.id) return
      sent = selected.id
      props.onResolve(selected.id, selected.choice)
    })
  const actions = createMemo(() => [
    { choice: 'cancel' as const, label: 'Cancel', variant: 'ghost' as const },
    props.request.kind === 'setup'
      ? { choice: 'create' as const, label: 'Create config.json', variant: 'solid' as const }
      : {
          choice: 'discard' as const,
          label: props.request.allowSave ? "Don't save" : 'Discard changes',
          variant: 'outline' as const
        },
    ...(props.request.allowSave
      ? [
          {
            choice: 'save' as const,
            label: props.request.files.length > 1 ? 'Save All' : 'Save',
            variant: 'solid' as const
          }
        ]
      : [])
  ])
  return (
    <Dialog
      open={decision() === null}
      onOpenChange={open => {
        if (!open) choose('cancel')
      }}
      onAfterClose={afterClose}
      title={props.request.title}
      description={props.request.description}
      dismissible={!busy()}
      hideClose={busy()}
      footer={
        <For each={actions()} keyed={action => action.choice}>
          {action => (
            <Button
              variant={action().variant}
              tone={action().variant === 'solid' ? 'primary' : 'default'}
              disabled={busy()}
              loading={busy() && action().choice === 'save'}
              onClick={() => choose(action().choice)}
            >
              {action().label}
            </Button>
          )}
        </For>
      }
    >
      <ul class="max-h-44 space-y-1 overflow-y-auto text-xs text-[var(--salp-text-muted)]">
        <For each={props.request.files}>{path => <li class="break-all">{path}</li>}</For>
      </ul>
    </Dialog>
  )
}
