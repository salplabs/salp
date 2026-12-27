import { createRoot, createSignal } from 'solid-js'
import { Button, Field, SidebarView, Textarea } from '@salpland/ui'
import { own, useCommands, useSidebars, useStorage, useWindows } from '@salpland/ide-extension-api'

export function activate() {
  const commands = useCommands()
  const sidebars = useSidebars()
  const storage = useStorage()
  const windows = useWindows()
  const notes = createRoot(dispose => {
    own(dispose)
    const stored = storage.read<unknown>('draft', '')
    const [value, setValue] = createSignal(typeof stored === 'string' ? stored : '')
    const [saved, setSaved] = createSignal(true)
    return {
      value,
      saved,
      update(next: string) {
        setValue(next)
        setSaved(storage.write('draft', next))
      }
    }
  })
  const render = () => (
    <Notes
      openWindow={() => {
        windows.open('notes')
      }}
      value={notes.value()}
      saved={notes.saved()}
      onUpdate={notes.update}
    />
  )
  sidebars.register({
    id: 'notes',
    title: 'Example Notes',
    icon: 'i-lucide-notebook-pen',
    mobile: true,
    render
  })
  windows.register({
    id: 'notes',
    title: 'Example Notes',
    icon: 'i-lucide-notebook-pen',
    description: 'The same draft is shared with the sidebar and saved on this device.',
    render
  })
  commands.register({
    id: 'show',
    title: 'Show Example Notes',
    icon: 'i-lucide-notebook-pen',
    run: () => {
      sidebars.show('notes')
    }
  })
  commands.register({
    id: 'window',
    title: 'Open Example Notes Window',
    icon: 'i-lucide-panel-top',
    run: () => {
      windows.open('notes')
    }
  })
}
function Notes(props: {
  openWindow(): void
  value: string
  saved: boolean
  onUpdate(value: string): void
}) {
  return (
    <SidebarView
      title="Example Notes"
      icon="notebook-pen"
      description="Bundled extension example"
      actions={[
        {
          id: 'window',
          label: 'Open notes window',
          icon: 'panel-top',
          run: props.openWindow
        }
      ]}
    >
      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
        <Field
          label="Notes"
          description="Stored locally for this extension; shared between its sidebar and window."
        >
          <Textarea
            ariaLabel="Extension notes"
            value={props.value}
            onValueChange={props.onUpdate}
            rows={10}
            placeholder="Write a note…"
          />
        </Field>
        <p class="text-xs text-[var(--salp-text-muted)]" role="status">
          {props.saved
            ? 'Saved on this device.'
            : 'Local storage is unavailable. This draft remains in memory.'}
        </p>
        <Button
          icon="eraser"
          size="sm"
          variant="ghost"
          disabled={!props.value}
          onClick={() => props.onUpdate('')}
        >
          Clear notes
        </Button>
      </div>
    </SidebarView>
  )
}
