import { createMemo, type Accessor, type Signal } from '@solidjs/signals'
import { biomeTintPreviewStore, type BiomeTintPreviewState } from './model/biomeTintStore'

export function useBiomeTintPreviewState(
  context: Accessor<object | null | undefined>,
  path: Accessor<string>
) {
  const current = createMemo(() => biomeTintPreviewStore(context(), path()))
  const field = <K extends keyof BiomeTintPreviewState>(
    key: K
  ): Signal<BiomeTintPreviewState[K]> => [
    createMemo(() => current().read()[key]),
    (value => {
      const store = current()
      const next: BiomeTintPreviewState[K] =
        typeof value === 'function' ? value(store.read()[key]) : (value as BiomeTintPreviewState[K])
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
