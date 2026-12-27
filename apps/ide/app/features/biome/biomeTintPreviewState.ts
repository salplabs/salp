import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type Accessor,
  type Signal
} from '@solidjs/signals'
import { biomeTintPreviewStore, type BiomeTintPreviewState } from './model/biomeTintStore'

/** Native subscribers share project/path preferences without sharing their owners. */
export function useBiomeTintPreviewState(
  context: Accessor<object | null | undefined>,
  path: Accessor<string>
) {
  let store = biomeTintPreviewStore(context(), path())
  const [read, setState] = createSignal(store.get())
  let stop = store.subscribe(() => setState(store.get()))
  createEffect(
    () => [context(), path()] as const,
    ([owner, file]) => {
      stop()
      store = biomeTintPreviewStore(owner, file)
      setState(store.get())
      stop = store.subscribe(() => setState(store.get()))
    },
    { defer: true }
  )
  onCleanup(() => stop())
  const field = <K extends keyof BiomeTintPreviewState>(
    key: K
  ): Signal<BiomeTintPreviewState[K]> => [
    createMemo(() => read()[key]),
    (value => {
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
