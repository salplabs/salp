import { createSignal, For } from 'solid-js'
import { Card, SettingGroup, SettingRow, ShortcutAddButton, ShortcutChip } from '@salplabs/ui'

type Row = { id: string; label: string; shortcuts: string[][] }

/** Clicking a chip or the dashed slot shows a frozen capture instead of listening for keys. */
export function ShortcutExample() {
  const [rows, setRows] = createSignal<Row[]>([
    { id: 'save', label: 'Save', shortcuts: [['⌘', 'S']] },
    {
      id: 'comment',
      label: 'Toggle comment',
      shortcuts: [
        ['⌘', '/'],
        ['⌘', '#']
      ]
    },
    { id: 'format', label: 'Format document', shortcuts: [] }
  ])
  const [recording, setRecording] = createSignal<string | null>('comment:1')
  const capture = (key: string) =>
    recording() === key ? { keys: ['⌘', '⇧'], complete: false } : undefined
  const toggle = (key: string) => setRecording(current => (current === key ? null : key))
  const remove = (id: string, index: number) =>
    setRows(all =>
      all.map(row =>
        row.id === id ? { ...row, shortcuts: row.shortcuts.filter((_, i) => i !== index) } : row
      )
    )
  return (
    <Card
      title="Shortcut chips"
      description="Each shortcut is one chip with its own remove button; the dashed slot adds another and records in place."
    >
      <SettingGroup>
        <For each={rows()}>
          {row => (
            <SettingRow label={row.label} class="py-2">
              <div class="flex flex-wrap items-center justify-end gap-1.5">
                <For each={row.shortcuts}>
                  {(parts, index) => (
                    <ShortcutChip
                      keys={parts}
                      label={`Change ${parts.join(' ')} for ${row.label}`}
                      capture={capture(`${row.id}:${index()}`)}
                      onEdit={() => toggle(`${row.id}:${index()}`)}
                      removeLabel={`Remove ${parts.join(' ')} from ${row.label}`}
                      onRemove={() => remove(row.id, index())}
                    />
                  )}
                </For>
                <ShortcutAddButton
                  label={`Add shortcut for ${row.label}`}
                  text={row.shortcuts.length ? undefined : 'Add shortcut'}
                  capture={capture(row.id)}
                  onClick={() => toggle(row.id)}
                />
              </div>
            </SettingRow>
          )}
        </For>
      </SettingGroup>
    </Card>
  )
}
