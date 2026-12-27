import { render } from '@solidjs/testing-library'
import { createSignal, flush, untrack } from 'solid-js'
import { expect, it } from 'vitest'
import { useNativeFeatureModel } from './useNativeFeatureModel'

function fixture(name: string) {
  let snapshot = { controls: { name }, content: Object.freeze({ value: 1 }), pending: false }
  const listeners = new Set<() => void>()
  const model = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    commands: {}
  }
  return {
    model,
    listeners,
    snapshot: () => snapshot,
    update: (next: Partial<typeof snapshot>) => {
      snapshot = { ...snapshot, ...next }
      listeners.forEach(listener => listener())
    }
  }
}

it('reconciles mutable metadata while replacing frozen data leaves and retaining unchanged owners', async () => {
  const f = fixture('initial')
  let state!: ReturnType<
    typeof useNativeFeatureModel<ReturnType<typeof f.snapshot>, object>
  >['state']
  const view = render(() => {
    const native = useNativeFeatureModel(() => f.model)
    state = native.state
    return (
      <div>
        <input aria-label="Name" value={state().controls.name} />
        <span data-testid="content">{state().content.value}</span>
        <span data-testid="pending">{String(state().pending)}</span>
      </div>
    )
  })
  try {
    flush()
    const input = view.getByRole('textbox', { name: 'Name' })
    const content = untrack(() => state().content)
    f.update({ controls: { name: 'updated' }, pending: true })
    flush()
    expect(view.getByRole('textbox', { name: 'Name' })).toBe(input)
    expect(input).toHaveProperty('value', 'updated')
    expect(untrack(() => state().content)).toBe(content)
    expect(view.getByTestId('pending').textContent).toBe('true')
    await Promise.resolve()
    const replacement = Object.freeze({ value: 2 })
    f.update({ content: replacement, pending: false })
    flush()
    expect(untrack(() => state().content)).toBe(replacement)
    expect(view.getByTestId('content').textContent).toBe('2')
    expect(view.getByTestId('pending').textContent).toBe('false')
    expect(content.value).toBe(1)
  } finally {
    view.unmount()
  }
  expect(f.listeners.size).toBe(0)
})

it('releases old snapshot subscriptions when model ownership changes or unmounts', () => {
  const first = fixture('first'),
    second = fixture('second')
  const [model, setModel] = createSignal(first.model)
  const view = render(() => {
    const native = useNativeFeatureModel(model)
    return <span data-testid="name">{native.state().controls.name}</span>
  })
  try {
    flush()
    expect(first.listeners.size).toBe(1)
    setModel(second.model)
    flush()
    expect(first.listeners.size).toBe(0)
    first.update({ controls: { name: 'obsolete' } })
    flush()
    expect(view.getByTestId('name').textContent).toBe('second')
    second.update({ controls: { name: 'current' } })
    flush()
    expect(view.getByTestId('name').textContent).toBe('current')
  } finally {
    view.unmount()
  }
  expect(second.listeners.size).toBe(0)
})

it('keeps shared opaque branches independent when a later publication splits their identities', () => {
  const shared = Object.freeze({ value: 1 })
  let snapshot = { left: shared, right: shared }
  const listeners = new Set<() => void>()
  const model = {
    getSnapshot: () => snapshot,
    commands: {},
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  const view = render(() => {
    const native = useNativeFeatureModel(() => model)
    return (
      <div>
        <span data-testid="left">{native.state().left.value}</span>
        <span data-testid="right">{native.state().right.value}</span>
      </div>
    )
  })
  try {
    flush()
    snapshot = { left: Object.freeze({ value: 2 }), right: shared }
    listeners.forEach(listener => listener())
    flush()
    expect(view.getByTestId('left').textContent).toBe('2')
    expect(view.getByTestId('right').textContent).toBe('1')
    expect(shared.value).toBe(1)
  } finally {
    view.unmount()
  }
})
