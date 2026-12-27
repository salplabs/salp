import {
  DEFAULT_BIOME_TINT_LAYER_SELECTION,
  normalizeBiomeTintLayerSelection,
  type BiomeTintCategory,
  type BiomeTintLayerSelection
} from './biomeTint'
import { normalizeAssetPath } from './pathUtils'

export type BiomeTintPreviewState = {
  selectedBiomeTintId: string | null
  enabled: boolean
  categoryOverride: BiomeTintCategory | null
  layerSelection: BiomeTintLayerSelection
}
type Store = {
  get(): BiomeTintPreviewState
  set<K extends keyof BiomeTintPreviewState>(key: K, value: BiomeTintPreviewState[K]): void
  subscribe(listener: () => void): () => void
}
const unscoped = new Map<string, Store>()
const scoped = new WeakMap<object, Map<string, Store>>()
/** One framework-neutral preview preference owner per project/path. */
export function biomeTintPreviewStore(context: object | null | undefined, path: string): Store {
  const stores = context
    ? (scoped.get(context) ??
      (() => {
        const next = new Map<string, Store>()
        scoped.set(context, next)
        return next
      })())
    : unscoped
  const key = normalizeAssetPath(path)
  const existing = stores.get(key)
  if (existing) return existing
  let state: BiomeTintPreviewState = {
    selectedBiomeTintId: null,
    enabled: false,
    categoryOverride: null,
    layerSelection: { ...DEFAULT_BIOME_TINT_LAYER_SELECTION }
  }
  const listeners = new Set<() => void>()
  const store: Store = {
    get: () => state,
    set(field, value) {
      state = {
        ...state,
        [field]:
          field === 'layerSelection'
            ? normalizeBiomeTintLayerSelection(value as BiomeTintLayerSelection)
            : value
      }
      for (const listener of listeners) listener()
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
  stores.set(key, store)
  return store
}
