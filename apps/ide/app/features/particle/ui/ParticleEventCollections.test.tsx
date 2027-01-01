import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ParticleEventCollections } from './ParticleEventCollections'

function fixture(initial: unknown, kind = 'distance-events') {
  const [value, setValue] = createSignal(initial)
  const changed = vi.fn((next: unknown) => setValue(() => next))
  const view = render(() => (
    <ParticleEventCollections
      value={value()}
      label="Events"
      identity="events"
      kind={kind}
      onChange={changed}
    />
  ))
  return { ...view, value, changed }
}

it.each([
  [
    { distance: '1', effects: 'first', custom: true },
    { distance: '2', events: ['second'] }
  ],
  { 1: 'first', 2: ['second'], looping: true }
])('rejects duplicate distance keys in array and map forms', initial => {
  const view = fixture(initial)
  try {
    const input = view.getAllByRole('textbox', { name: 'Distance' })[1]!
    fireEvent.input(input, { target: { value: '1.0' } })
    fireEvent.blur(input)
    flush()
    expect(view.changed).not.toHaveBeenCalled()
    expect(view.value()).toEqual(initial)
  } finally {
    view.unmount()
  }
})

it('retains independent pending event-name drafts for each marker', () => {
  const view = fixture({ 0: 'first', 1: 'second' }, 'event-timeline')
  try {
    const [first, second] = view.getAllByRole('textbox', {
      name: 'Event names'
    }) as HTMLInputElement[]
    fireEvent.input(first!, { target: { value: 'pending_first' } })
    flush()
    expect(first!.value).toBe('pending_first')
    expect(second!.value).toBe('')
    fireEvent.input(second!, { target: { value: 'added_second' } })
    flush()
    fireEvent.keyDown(second!, { key: 'Enter' })
    flush()
    expect(view.value()).toEqual({ 0: 'first', 1: ['second', 'added_second'] })
    expect(first!.value).toBe('pending_first')
    expect(second!.value).toBe('')
  } finally {
    view.unmount()
  }
})

it.each([
  ['event-timeline', 'Time', { '0.5': 'first', '1.5': 'second' }],
  ['distance-events', 'Distance', [{ distance: 2, effects: 'start' }]]
] as const)('leaves untouched %s markers in their authored form', (kind, label, initial) => {
  const view = fixture(initial, kind)
  try {
    const field = view.getAllByRole('textbox', { name: label })[0]!
    field.focus()
    field.blur()
    flush()
    expect(view.changed).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})
