import {
  createEffect,
  createMemo,
  createSignal,
  type Accessor,
  type Signal
} from '@solidjs/signals'
import { biomeTintPreviewStore, type BiomeTintPreviewState } from './model/biomeTintStore'

/** Native subscribers share project/path preferences without sharing their owners. */
export function useBiomeTintPreviewState(
  context: Accessor<object | null | undefined>,
  path: Accessor<string>
) {
  const current = createMemo(() => biomeTintPreviewStore(context(), path()))
  const [read, setState] = createSignal(() => current().get())
  createEffect(current, store => {
    // A sibling can edit the shared preferences before this effect settles.
    setState(store.get())
    return store.subscribe(() => setState(store.get()))
  })
  const field = <K extends keyof BiomeTintPreviewState>(
    key: K
  ): Signal<BiomeTintPreviewState[K]> => [
    createMemo(() => read()[key]),
    (value => {
      const store = current()
      const next: BiomeTintPreviewState[K] =
        typeof value === 'function' ? value(store.get()[key]) : (value as BiomeTintPreviewState[K])
      store.set(key, next)
      return next
    }) as Signal<BiomeTintPreviewState[K]>[1]
  ]
  return {
    selectedBiomeTintId: field('selectedBiomeTintId'),
    enabled: field('enabled'),
    categoryOverride: field('categoryOverride'),
    layerSelection: field('layerSelection')
  }
}
