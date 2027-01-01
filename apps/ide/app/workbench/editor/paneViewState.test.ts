import { createEffect } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { TabStateStore } from '~/workbench/tabs/tabState'
import { paneViewState } from './paneViewState'

function session(initial: Record<string, unknown>) {
  const store = new TabStateStore()
  const viewState = store.getOrCreate<Record<string, unknown>>('tab', {
    version: 1,
    create: () => initial
  })
  const snapshot = store.snapshotReader<Record<string, unknown>>('tab')
  return {
    store,
    session: {
      viewState,
      updateViewState: (edit: (draft: Record<string, unknown>) => void) =>
        store.mutate('tab', edit),
      snapshotViewState: () => snapshot() ?? viewState
    }
  }
}

it('retains direct pane assignments in the canonical tab state', () => {
  const { store, session: tab } = session({ textureView: { pxPerTexel: 4 } })
  const view = paneViewState(tab)
  view.textureView = { pxPerTexel: 16, viewportScroll: { left: 5, top: 9 } }
  expect(store.current('tab')).toEqual({
    textureView: { pxPerTexel: 16, viewportScroll: { left: 5, top: 9 } }
  })
  expect(store.serialize('tab')!.value).toEqual({
    textureView: { pxPerTexel: 16, viewportScroll: { left: 5, top: 9 } }
  })
  expect(view.textureView).toEqual({ pxPerTexel: 16, viewportScroll: { left: 5, top: 9 } })
})

it('merges Object.assign writes and supports deletion without dropping other keys', () => {
  const { store, session: tab } = session({ panels: { open: true }, section: 'a' })
  const view = paneViewState(tab)
  Object.assign(view, { section: 'b', selectedLayer: 'secondary' })
  delete view.panels
  expect(store.current('tab')).toEqual({ section: 'b', selectedLayer: 'secondary' })
  expect(Object.keys(view).sort()).toEqual(['section', 'selectedLayer'])
  expect('panels' in view).toBe(false)
})

it('still tracks reads through the retained store', async () => {
  const { session: tab } = session({ zoom: 1 })
  const view = paneViewState(tab)
  const seen: unknown[] = []
  const pane = createLifetime()
  pane.run(() =>
    createEffect(
      () => view.zoom,
      value => {
        seen.push(value)
      }
    )
  )
  await new Promise(resolve => setTimeout(resolve, 0))
  view.zoom = 3
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(seen).toEqual([1, 3])
  pane.dispose()
})
