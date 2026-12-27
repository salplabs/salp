import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal, For, Show } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { TreeOutline, TreeOutlineItem } from './tree-outline'

it('moves selection with focus, asks the host to expand, and leaves inline controls their keys', async () => {
  const [selected, setSelected] = createSignal<string | null>(null)
  const [open, setOpen] = createSignal(false)
  const rowKey = vi.fn()
  const rows = () => [
    { value: '/name', label: 'Name' },
    { value: '/stats', label: 'Stats' },
    ...(open() ? [{ value: '/stats/health', label: 'Health' }] : [])
  ]
  render(() => (
    <TreeOutline
      ariaLabel="Entity"
      items={[
        { value: '/name', label: 'Name' },
        {
          value: '/stats',
          label: 'Stats',
          children: open() ? [{ value: '/stats/health', label: 'Health' }] : []
        }
      ]}
      expanded={open() ? ['/stats'] : []}
      onExpandedChange={(_, next) => setOpen(next)}
      value={selected()}
      onValueChange={setSelected}
      onRowKeyDown={(event, value) => rowKey(event.key, value)}
    >
      <For each={rows()}>
        {row => (
          <TreeOutlineItem value={row.value} label={row.label}>
            {row.label}
            <Show when={row.value === '/name'}>
              <input aria-label="Name value" />
            </Show>
          </TreeOutlineItem>
        )}
      </For>
    </TreeOutline>
  ))
  await settled()
  const name = screen.getByRole('treeitem', { name: 'Name' })
  name.focus()
  fireEvent.keyDown(name, { key: 'ArrowDown' })
  await settled()
  expect(selected()).toBe('/stats')
  const stats = screen.getByRole('treeitem', { name: 'Stats' })
  expect(document.activeElement).toBe(stats)
  expect(stats.getAttribute('aria-expanded')).toBe('false')
  fireEvent.keyDown(stats, { key: 'ArrowRight' })
  await settled()
  expect(open()).toBe(true)
  expect(screen.getByRole('treeitem', { name: 'Health' }).getAttribute('aria-level')).toBe('2')
  expect(rowKey).toHaveBeenCalledWith('ArrowRight', '/stats')
  const input = screen.getByRole('textbox', { name: 'Name value' })
  const keysBefore = rowKey.mock.calls.length
  input.focus()
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  await settled()
  expect(document.activeElement).toBe(input)
  expect(selected()).toBe('/stats')
  expect(rowKey).toHaveBeenCalledTimes(keysBefore)
  const entries = createAgent()
    .snapshot()
    .filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
})
