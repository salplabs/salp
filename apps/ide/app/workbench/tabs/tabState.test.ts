import { describe, expect, it } from 'vitest'
import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { trackLifetimes } from '../../../test/lifetimes'
import { whenSettled } from '~/shared/settled'
import { TabStateStore } from './tabState'

const newLifetime = trackLifetimes('reverse')
function owned<T>(create: () => T): T {
  return newLifetime().run(create)
}

describe('TabStateStore', () => {
  it('drops pending state from a different version when the editor opens', () => {
    const store = owned(() => new TabStateStore())
    store.seed({ restored: { version: 1, value: { zoom: 2 } } })
    expect(store.getOrCreate('restored', { version: 2, create: () => ({ zoom: 1 }) })).toEqual({
      zoom: 1
    })
    expect(store.snapshot().restored).toEqual({ version: 2, value: { zoom: 1 } })
  })
  it('opens a closed file where its text was left', () => {
    const store = owned(() => new TabStateStore())
    const definition = {
      version: 1,
      create: () => ({ zoom: 1 }),
      place: { kind: 'file', path: 'a.json' }
    }
    const textScroll = { line: 40, offset: 3, left: 0 }
    const textSelection = { ranges: [{ anchor: 5, head: 5 }], main: 0 }
    store.getOrCreate('first', definition)
    store.mutate('first', (draft: { zoom: number }) => void (draft.zoom = 2))
    store.connect('first', () => ({ textScroll, textSelection }))
    store.remove('first')
    expect(store.getOrCreate('second', definition)).toEqual({ zoom: 1, textScroll, textSelection })
    expect(
      store.getOrCreate('other', { ...definition, place: { kind: 'file', path: 'b.json' } })
    ).toEqual({ zoom: 1 })
    store.clear()
    expect(store.getOrCreate('third', definition)).toEqual({ zoom: 1 })
  })
  it('creates, serializes, and restores versioned state', () => {
    const store = owned(() => new TabStateStore())
    const definition = {
      version: 2,
      create: () => ({ tool: 'select', zoom: 1 })
    }
    expect(store.getOrCreate('tab-1', definition)).toEqual({ tool: 'select', zoom: 1 })
    store.set('tab-1', { tool: 'move', zoom: 2 })
    expect(store.serialize('tab-1')).toEqual({ version: 2, value: { tool: 'move', zoom: 2 } })
    const reopened = owned(() => new TabStateStore())
    reopened.seed({ 'tab-2': store.serialize('tab-1')! })
    const restored = reopened.getOrCreate('tab-2', definition)
    expect(restored).toEqual({ tool: 'move', zoom: 2 })
  })
  it('removes state and its schema together', () => {
    const store = owned(() => new TabStateStore())
    store.getOrCreate('tab-1', { version: 1, create: () => ({ value: true }) })
    expect(store.serialize('tab-1')).not.toBeNull()
    store.remove('tab-1')
    expect(store.serialize('tab-1')).toBeNull()
  })
  it('publishes explicit nested draft mutations in the native graph', async () => {
    const store = owned(() => new TabStateStore())
    const state = store.getOrCreate('tab-1', {
      version: 1,
      create: () => ({ panel: { open: false } })
    })
    const seen: boolean[] = []
    owned(() =>
      createEffect(
        () => state.panel.open,
        value => {
          seen.push(value)
        }
      )
    )
    await whenSettled()
    store.mutate<{ panel: { open: boolean } }>('tab-1', draft => {
      draft.panel.open = true
    })
    expect(store.current('tab-1')).toEqual({ panel: { open: true } })
    await whenSettled()
    expect(seen).toEqual([false, true])
  })
  it('reacts when a tab state is created, replaced, or removed', async () => {
    const store = owned(() => new TabStateStore())
    const seen: Array<string | undefined> = []
    owned(() =>
      createEffect(
        () => store.get<{ tool: string }>('tab-1')?.tool,
        value => {
          seen.push(value)
        }
      )
    )
    await whenSettled()
    store.set('tab-1', { tool: 'select' })
    await whenSettled()
    store.set('tab-1', { tool: 'move' })
    await whenSettled()
    store.remove('tab-1')
    await whenSettled()
    expect(seen).toEqual([undefined, 'select', 'move', undefined])
  })
  it('keeps tab-owned graph state alive after its creating pane retires', async () => {
    const store = owned(() => new TabStateStore())
    const original = createLifetime(),
      reopened = createLifetime()
    let released = 0
    const definition = {
      version: 1,
      create: () => {
        onCleanup(() => {
          released++
        })
        const [zoom, setZoom] = createSignal(1)
        return { panel: { open: false }, zoom, setZoom, label: createMemo(() => `Zoom ${zoom()}`) }
      }
    }
    const state = original.run(() => store.getOrCreate('retained', definition))
    original.dispose()
    const seen: string[] = []
    const restored = reopened.run(() => {
      const state = store.getOrCreate('retained', definition)
      createEffect(
        () => `${state.panel.open}:${state.label()}`,
        value => {
          seen.push(value)
        }
      )
      return state
    })
    expect(restored).toBe(state)
    expect(released).toBe(0)
    await whenSettled()
    store.mutate<{ panel: { open: boolean } }>('retained', draft => {
      draft.panel.open = true
    })
    state.setZoom(2)
    await whenSettled()
    expect(seen).toEqual(['false:Zoom 1', 'true:Zoom 2'])
    reopened.dispose()
    store.remove('retained')
    expect(released).toBe(1)
    store.clear()
    expect(released).toBe(1)
  })
  it('restores a portable snapshot under a fresh tab owner', async () => {
    const store = owned(() => new TabStateStore())
    const definition = { version: 1, create: () => ({ panel: { open: false } }) }
    const original = store.getOrCreate('original', definition)
    const saved = store.serialize('original')!
    store.remove('original')
    store.seed({ restored: saved })
    const restored = store.getOrCreate('restored', definition)
    const seen: boolean[] = []
    owned(() =>
      createEffect(
        () => restored.panel.open,
        value => {
          seen.push(value)
        }
      )
    )
    await whenSettled()
    store.mutate<{ panel: { open: boolean } }>('restored', draft => {
      draft.panel.open = true
    })
    await whenSettled()
    expect(seen).toEqual([false, true])
    expect(restored).not.toBe(original)
    expect(original.panel.open).toBe(false)
  })
})

it('remembers the new name when an editor closes after a move', () => {
  const store = owned(() => new TabStateStore())
  const definition = { version: 1, create: () => ({}), place: { kind: 'file', path: 'a.json' } }
  const textScroll = { line: 40, offset: 3, left: 0 }
  store.getOrCreate('first', definition)
  store.connect('first', () => ({ textScroll }))
  definition.place.path = 'b.json'
  store.remove('first')
  expect(
    store.getOrCreate('second', { ...definition, place: { kind: 'file', path: 'b.json' } })
  ).toEqual({ textScroll })
  expect(
    store.getOrCreate('other', { ...definition, place: { kind: 'file', path: 'a.json' } })
  ).toEqual({})
})
