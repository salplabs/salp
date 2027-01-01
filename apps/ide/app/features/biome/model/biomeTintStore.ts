import { createSignal, runWithOwner } from '@solidjs/signals'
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
function createPreferences() {
  // A second view can open before the first view's writes have settled.
  const state: BiomeTintPreviewState = {
    selectedBiomeTintId: null,
    enabled: false,
    categoryOverride: null,
    layerSelection: { ...DEFAULT_BIOME_TINT_LAYER_SELECTION }
  }
  const [read, publish] = createSignal(state, { equals: false, ownedWrite: true })
  return {
    read,
    set<K extends keyof BiomeTintPreviewState>(key: K, value: BiomeTintPreviewState[K]) {
      if (key === 'layerSelection') state.layerSelection = normalizeBiomeTintLayerSelection(value)
      else state[key] = value
      publish(state)
    }
  }
}

type Store = ReturnType<typeof createPreferences>
const unscoped = new Map<string, Store>()
const scoped = new WeakMap<object, Map<string, Store>>()

export function biomeTintPreviewStore(context: object | null | undefined, path: string): Store {
  let stores = context ? scoped.get(context) : unscoped
  if (!stores) {
    stores = new Map()
    scoped.set(context!, stores)
  }
  const key = normalizeAssetPath(path)
  let store = stores.get(key)
  if (!store) {
    // Preferences outlive the first view that opens this texture.
    store = runWithOwner(null, createPreferences)
    stores.set(key, store)
  }
  return store
}
