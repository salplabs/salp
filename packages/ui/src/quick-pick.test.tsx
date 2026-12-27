import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createMemo, createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { QuickPick, type QuickPickSection } from './quick-pick'

const all: QuickPickSection[] = [
  {
    id: 'events',
    label: 'Events',
    items: [{ id: 'event:spawn', label: 'Spawned', detail: 'Built-in event' }]
  },
  {
    id: 'responses',
    label: 'Responses',
    items: [
      { id: 'response:sound', label: 'Play sound' },
      { id: 'response:off', label: 'Unavailable', disabled: true },
      { id: 'response:say', label: 'Say text' }
    ]
  }
]

function setup() {
  const selected = vi.fn()
  const escaped = vi.fn()
  const view = render(() => {
    const [query, setQuery] = createSignal('')
    const sections = createMemo(() =>
      all
        .map(section => ({
          ...section,
          items: section.items.filter(item =>
            item.label.toLowerCase().includes(query().toLowerCase())
          )
        }))
        .filter(section => section.items.length)
    )
    return (
      <QuickPick
        label="Add node"
        listLabel="Matching nodes"
        query={query()}
        onQueryChange={setQuery}
        sections={sections()}
        onSelect={item => selected(item.id)}
        onEscape={escaped}
        emptyText="No matching nodes."
      />
    )
  })
  const input = screen.getByRole('combobox', { name: 'Add node' }) as HTMLInputElement
  const active = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '')
  return { view, input, active, selected, escaped }
}

it('moves through grouped results from the field, skips unavailable ones and runs the highlight', async () => {
  const { view, input, active, selected } = setup()
  await settled()
  expect(screen.getByRole('group', { name: 'Responses' })).toBeTruthy()
  expect(active()?.textContent).toContain('Spawned')
  input.focus()
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  await settled()
  expect(active()?.textContent).toContain('Say text')
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(selected).toHaveBeenCalledExactlyOnceWith('response:say')
  view.unmount()
})

it('lets the host rank results as the query changes and closes on Escape', async () => {
  const { view, input, active, selected, escaped } = setup()
  await settled()
  fireEvent.input(input, { target: { value: 'sound' } })
  await settled()
  expect(screen.queryByRole('group', { name: 'Events' })).toBeNull()
  expect(active()?.textContent).toContain('Play sound')
  fireEvent.click(screen.getByRole('option', { name: 'Play sound' }))
  expect(selected).toHaveBeenCalledExactlyOnceWith('response:sound')
  fireEvent.input(input, { target: { value: 'nothing' } })
  await settled()
  expect(screen.getByText('No matching nodes.')).toBeTruthy()
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(escaped).toHaveBeenCalledOnce()
  view.unmount()
})

it('lets an agent read and search the picker', async () => {
  const agent = createAgent()
  const { view } = setup()
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const picker = entries.find(entry => entry.component === 'command')!
  expect(picker.label).toBe('Add node')
  const result = await agent.act({
    steps: [{ ref: picker.ref, action: 'setQuery', args: ['say'] }]
  })
  expect(result.ok, result.error?.message).toBe(true)
  await settled()
  expect(screen.getAllByRole('option').map(option => option.getAttribute('aria-label'))).toEqual([
    'Say text'
  ])
  view.unmount()
})
