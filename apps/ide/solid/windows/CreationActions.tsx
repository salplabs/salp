import { Show } from 'solid-js'
import { Alert, Button } from '@salplabs/ui'

export function CreationActions(props: {
  busy: boolean
  error?: string | null
  disabled?: boolean
  label?: string
  onCancel(): void
}) {
  return (
    <div class="space-y-3">
      <Show when={props.error}>
        <Alert tone="danger" title={props.error!} />
      </Show>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          tone="primary"
          loading={props.busy}
          disabled={props.busy || props.disabled}
        >
          {props.label ?? 'Create'}
        </Button>
      </div>
    </div>
  )
}
