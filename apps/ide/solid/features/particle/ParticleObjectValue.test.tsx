import { fireEvent, render, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it } from 'vitest'
import { ParticleObjectValue } from './ParticleObjectValue'

const cleanups: Array<() => void> = []
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach(cleanup => cleanup())
)

function mount(initial: unknown, readOnly = false) {
  const [value, setValue] = createSignal<unknown>(initial)
  const changes: unknown[] = []
  const view = render(() => (
    <ParticleObjectValue
      label="Settings"
      identity="particle:test"
      value={value()}
      readOnly={readOnly}
      onChange={next => {
        changes.push(next)
        setValue(next)
      }}
    />
  ))
  cleanups.push(view.unmount)
  flush()
  return { view, value, changes }
}

const commit = (input: HTMLElement, text: string) => {
  fireEvent.input(input, { target: { value: text } })
  flush()
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
}

describe('particle structured values through the shared JSON form', () => {
  it('edits a nested value and keeps unknown siblings and authored types', () => {
    const f = mount({ speed: 2, nested: { name: 'spark', flags: [true, 'x'] }, custom: 'kept' })
    commit(f.view.getByRole('textbox', { name: 'Name' }), 'ember')
    expect(f.value()).toEqual({
      speed: 2,
      nested: { name: 'ember', flags: [true, 'x'] },
      custom: 'kept'
    })
    commit(f.view.getByRole('textbox', { name: 'Speed' }), '5')
    expect(f.value()).toEqual({
      speed: 5,
      nested: { name: 'ember', flags: [true, 'x'] },
      custom: 'kept'
    })
    expect(typeof (f.value() as { speed: unknown }).speed).toBe('number')
  })

  it('appends array items without touching the other items', () => {
    const f = mount({ list: ['a', 'b'] })
    fireEvent.click(f.view.getByRole('button', { name: /Add item/ }))
    flush()
    expect((f.value() as { list: unknown[] }).list).toHaveLength(3)
    expect((f.value() as { list: unknown[] }).list.slice(0, 2)).toEqual(['a', 'b'])
  })

  it('does not change a read-only value', () => {
    const f = mount({ name: 'spark' }, true)
    const input = f.view.getByRole('textbox', { name: 'Name' })
    expect(input).toHaveProperty('disabled', true)
    commit(input, 'ember')
    expect(f.changes).toEqual([])
    expect(within(f.view.container).queryByRole('button', { name: /Add item/ })).toBeNull()
  })
})
