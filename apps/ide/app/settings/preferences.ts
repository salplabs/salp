import { createLifetime } from '~/shared/owner'
import { Cell } from '~/shared/cell'
import { createMemo, createRoot, getOwner, type Accessor, type Owner } from '@solidjs/signals'
import { editorPanelLayoutCache } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { APP_PREFERENCES, type PreferenceDefinition } from './preferenceDefinitions'
import { browserStorage, readStored, removeStored, writeStored } from '~/shared/persistentStorage'

type Preferences = typeof APP_PREFERENCES
export type PreferenceId = keyof Preferences
export const preferenceIds = Object.keys(APP_PREFERENCES) as PreferenceId[]
type PreferenceValue<D extends PreferenceDefinition> = D extends { kind: 'boolean' }
  ? boolean
  : D extends { kind: 'number' }
    ? number
    : D extends { options: readonly { value: infer Value }[] }
      ? Value
      : string
export type PreferenceValues = { [K in PreferenceId]: PreferenceValue<Preferences[K]> }

function normalizePreference(definition: PreferenceDefinition, value: unknown) {
  if (definition.kind === 'number') {
    const number =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim()
          ? Number(value)
          : NaN
    if (!Number.isFinite(number)) return definition.default
    return Math.min(
      definition.max ?? Infinity,
      Math.max(definition.min ?? -Infinity, Math.round(number))
    )
  }
  if (definition.kind === 'boolean') {
    if (value === true || value === 'true') return true
    if (value === false || value === 'false') return false
    return definition.default
  }
  if (typeof value !== 'string') return definition.default
  if (definition.options && !definition.options.some(option => option.value === value))
    return definition.default
  return value
}

export function createPreferenceStore(storage = browserStorage(), parent: Owner | null = null) {
  const lifetime = createLifetime(parent)
  return lifetime.run(() => {
    const current = new Cell<Readonly<PreferenceValues>>(
      Object.fromEntries(
        Object.entries(APP_PREFERENCES).map(([id, definition]) => [
          id,
          normalizePreference(definition, readStored(storage, definition.key))
        ])
      ) as PreferenceValues
    )
    const listeners = new Set<(values: Readonly<PreferenceValues>, changed: PreferenceId) => void>()
    const values = Object.fromEntries(
      preferenceIds.map(id => [id, createMemo(() => current.value[id])])
    ) as unknown as { [K in PreferenceId]: Accessor<PreferenceValues[K]> }
    function update<K extends PreferenceId>(id: K, next: PreferenceValues[K]): void {
      if (!lifetime.active) return
      const definition = APP_PREFERENCES[id]
      const normalized = normalizePreference(definition, next) as PreferenceValues[K]
      if (Object.is(current.now[id], normalized)) return
      current.set({ ...current.now, [id]: normalized })
      writeStored(storage, definition.key, String(normalized))
      if (id === 'editorPanelCacheCapacity' && storage === browserStorage())
        editorPanelLayoutCache().resize(Number(normalized))
      for (const listener of [...listeners]) listener(current.now, id)
    }
    /** Plain listeners let framework-independent views, such as the code editor, follow changes synchronously. */
    function subscribe(
      listener: (values: Readonly<PreferenceValues>, changed: PreferenceId) => void
    ) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    function reset(id: PreferenceId) {
      if (!lifetime.active) return
      update(id, APP_PREFERENCES[id].default)
      // Whoever goes back to the default also gets a later one.
      removeStored(storage, APP_PREFERENCES[id].key)
    }
    return {
      values,
      snapshot: () => current.now,
      update,
      reset,
      subscribe,
      dispose: () => {
        listeners.clear()
        lifetime.dispose()
      }
    }
  })
}

/**
 * Parent of the shared store's root, created with the module. The store is
 * created on first use, which can be inside an effect callback, where Solid
 * does not allow an unowned root.
 */
const sharedOwner = createRoot(() => getOwner())
let store: ReturnType<typeof createPreferenceStore> | undefined
function preferenceStore() {
  return (store ??= createPreferenceStore(browserStorage(), sharedOwner))
}
export function usePreferenceValues() {
  return preferenceStore().values
}
export function preferenceSnapshot() {
  return preferenceStore().snapshot()
}
export function updatePreference<K extends PreferenceId>(key: K, value: PreferenceValues[K]) {
  preferenceStore().update(key, value)
}
export function resetPreference(key: PreferenceId) {
  preferenceStore().reset(key)
}
export function subscribePreferences(
  listener: (values: Readonly<PreferenceValues>, changed: PreferenceId) => void
) {
  return preferenceStore().subscribe(listener)
}

/** Tells whether the GPU may draw, now and whenever the user changes that. */
export function watchGpuPreference(update: (isWanted: boolean) => void): () => void {
  update(useEditorGpu())
  return subscribePreferences((_, changed) => {
    if (changed === 'editorGpuRendering' || changed === 'editorScreenReader') update(useEditorGpu())
  })
}

export function useEditorGpu(): boolean {
  const prefs = preferenceSnapshot()
  return prefs.editorGpuRendering && !prefs.editorScreenReader
}
