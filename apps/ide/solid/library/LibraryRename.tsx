import { createMemo, createEffect, createSignal, onSettled, untrack } from 'solid-js'
import { Button, Dialog, Input } from '@salpland/ui'
import type { ProjectCatalogEntry } from '@salpland/ide-runtime/protocol'

export function LibraryRename(props: {
  target: ProjectCatalogEntry | null
  onClose(): void
  onRename(id: string, name: string): void
}) {
  const [name, setName] = createSignal('')
  const [closing, setClosing] = createSignal(false)
  let pending:
      | {
          id: string
          name: string
        }
      | undefined,
    input: HTMLInputElement | undefined,
    disposed = false
  onSettled(() => () => {
    disposed = true
    pending = undefined
  })
  createEffect(
    createMemo(() => ({ id: props.target?.id, name: props.target?.name }), {
      equals: (before, next) => before.id === next.id && before.name === next.name
    }),
    target => {
      setName(target.name ?? '')
      setClosing(false)
      pending = undefined
    }
  )
  const confirm = () => {
    const target = props.target
    if (!target || !name().trim()) return
    pending = { id: target.id, name: name().trim() }
    setClosing(true)
  }
  return (
    <Dialog
      open={!!props.target && !closing()}
      onOpenChange={open => {
        if (!open) {
          pending = undefined
          props.onClose()
        }
      }}
      title="Rename project"
      description="Only the name shown in Salp changes; the folder stays where it is."
      initialFocus={() => input}
      onAfterClose={() => {
        const next = pending
        pending = undefined
        if (!disposed && next && untrack(() => props.target?.id) === next.id)
          props.onRename(next.id, next.name)
        if (!disposed) props.onClose()
      }}
      footer={
        <div class="flex justify-end gap-2">
          <Button variant="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button tone="primary" disabled={!name().trim()} onClick={confirm}>
            Rename
          </Button>
        </div>
      }
    >
      <form
        onSubmit={event => {
          event.preventDefault()
          confirm()
        }}
      >
        <Input
          label="Project name"
          value={name()}
          onValueChange={setName}
          inputRef={element => {
            input = element
          }}
        />
      </form>
    </Dialog>
  )
}
