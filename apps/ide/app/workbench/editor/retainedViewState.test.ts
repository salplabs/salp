import { whenSettled as settled } from '~/shared/settled'
import { createEffect, onCleanup, untrack } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { createRetainedViewState } from './retainedViewState'
import { TabStateStore } from '~/workbench/tabs/tabState'

it('advances the canonical draft before native view publication without flushing', async () => {
  const state = createRetainedViewState(() => ({ zoom: 1, scroll: { top: 0 } }))
  const seen: number[] = []
  const pane = createLifetime()
  pane.run(() =>
    createEffect(
      () => state.state.zoom,
      value => {
        seen.push(value)
      }
    )
  )
  await settled()
  state.update(draft => {
    draft.zoom = 2
    draft.scroll.top = 40
  })
  expect(state.snapshot()).toEqual({ zoom: 2, scroll: { top: 40 } })
  expect(untrack(() => state.state.zoom)).toBe(1)
  await settled()
  expect(untrack(() => state.state.scroll.top)).toBe(40)
  expect(seen).toEqual([1, 2])
  pane.dispose()
  state.dispose()
})

it('retains the same view and subscriptions across the last pane leaving, and releases once with its tab', async () => {
  const workspace = createLifetime()
  let released = 0
  const state = workspace.run(() =>
    createRetainedViewState(() => {
      onCleanup(() => {
        released++
      })
      return { selection: { anchor: 0 }, scroll: { top: 0 } }
    })
  )
  const first = workspace.run(() => createLifetime())
  first.run(() =>
    state.update(draft => {
      draft.selection.anchor = 12
      draft.scroll.top = 80
    })
  )
  first.dispose()
  expect(released).toBe(0)
  const seen: number[] = []
  const next = workspace.run(() => createLifetime())
  next.run(() =>
    createEffect(
      () => state.state.selection.anchor,
      value => {
        seen.push(value)
      }
    )
  )
  await settled()
  expect(seen).toEqual([12])
  state.update(draft => {
    draft.selection.anchor = 18
  })
  await settled()
  expect(seen).toEqual([12, 18])
  state.dispose()
  expect(released).toBe(1)
  state.update(() => {
    throw new Error('retired command must not execute')
  })
  workspace.dispose()
  expect(released).toBe(1)
})

it('serializes the departing native text tab draft before the graph settles', async () => {
  const store = new TabStateStore()
  const definition = {
    version: 1,
    create: () => ({ textSelection: { anchor: 0 }, textScroll: { top: 0 } })
  }
  const original = store.getOrCreate('text', definition)
  store.mutate<ReturnType<typeof definition.create>>('text', draft => {
    draft.textSelection.anchor = 9
    draft.textScroll.top = 50
  })
  const saved = store.serialize('text')!
  expect(saved.value).toEqual({ textSelection: { anchor: 9 }, textScroll: { top: 50 } })
  store.remove('text')
  store.seed({ moved: saved })
  const restored = store.getOrCreate('moved', definition)
  expect(restored).not.toBe(original)
  await settled()
  expect(untrack(() => restored.textSelection.anchor)).toBe(9)
  store.clear()
})

it('releases a failed retained-state factory immediately', () => {
  let released = 0
  expect(() =>
    createRetainedViewState(() => {
      onCleanup(() => {
        released++
      })
      throw new Error('state setup failed')
    })
  ).toThrow('state setup failed')
  expect(released).toBe(1)
})
