import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ParticleEventValue } from './ParticleEventValue'

vi.mock('./ParticleExpression', () => ({ ParticleExpression: () => <span>Expression</span> }))

it.each(['sequence', 'randomize'])(
  'replaces a nested %s action while preserving its metadata and siblings',
  async kind => {
    const metadata = { label: 'Retain metadata', ...(kind === 'randomize' ? { weight: 7 } : {}) }
    const sibling = { log: 'Next action' }
    const [value, setValue] = createSignal<Record<string, unknown>>({
      [kind]: [{ ...metadata, expression: 'variable.old' }, sibling],
      custom: true
    })
    const view = render(() => (
      <ParticleEventValue
        value={value()}
        label="Event"
        identity="test"
        onChange={next => setValue(next as Record<string, unknown>)}
      />
    ))
    const action = view
      .getAllByRole('combobox', { name: 'Event action' })
      .find(select => select.textContent === 'Expression')!
    fireEvent.keyDown(action, { key: 'ArrowDown' })
    await waitFor(() =>
      expect(document.querySelector('[role="option"][data-key="sound_effect"]')).toBeTruthy()
    )
    fireEvent.click(document.querySelector('[role="option"][data-key="sound_effect"]')!)
    flush()
    expect(value()).toEqual({
      [kind]: [{ ...metadata, sound_effect: { event_name: '', volume: '1', pitch: '1' } }, sibling],
      custom: true
    })
    expect(
      view
        .getAllByRole('combobox', { name: 'Event action' })
        .some(select => select.textContent === 'Sound effect')
    ).toBe(true)
  }
)
