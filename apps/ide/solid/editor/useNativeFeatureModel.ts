import { createEffect, createMemo, createStore, reconcile, untrack } from 'solid-js'
import { markRaw } from '@solidjs/signals'
import type { NativeFeatureModel } from './nativePane'
/** Publish plain adapter snapshots through one property-granular Solid store. */
export function useNativeFeatureModel<S extends object, C>(source: () => NativeFeatureModel<S, C>) {
  const model = createMemo(source)
  const initial = untrack(() => model().getSnapshot())
  const initialModel = untrack(model)
  const [state, setState] = createStore<{
    value: S
  }>({ value: initial })
  createEffect(model, current => {
    // Adapters that keep unchanged snapshot fields by identity only pay for
    // the fields that changed; others reconcile every key as before. The
    // store already holds the initial snapshot's objects, so they count as applied.
    const applied = new Map<string, unknown>(
      current === initialModel ? Object.entries(initial as Record<string, unknown>) : []
    )
    const sync = () =>
      untrack(() => {
        const next = current.getSnapshot() as Record<string, unknown>
        setState(draft => {
          const target = draft.value as Record<string, unknown>
          for (const key of Object.keys(next)) {
            const value = next[key]
            if (applied.has(key) && applied.get(key) === value) continue
            applied.set(key, value)
            const previous = target[key]
            // Keyed objects with a new identity are replaced, as a parent reconcile would.
            // Adapters freeze data they publish as opaque leaves; Solid 2 wraps frozen objects
            // unless they're marked raw.
            const reconcilable =
              !!value &&
              !!previous &&
              typeof value === 'object' &&
              typeof previous === 'object' &&
              !Object.isFrozen(value) &&
              !Object.isFrozen(previous) &&
              Array.isArray(value) === Array.isArray(previous) &&
              (Array.isArray(value) ||
                (value as { id?: unknown }).id === (previous as { id?: unknown }).id)
            if (reconcilable) reconcile(value, 'id')(previous)
            else
              target[key] =
                value && typeof value === 'object' && Object.isFrozen(value)
                  ? markRaw(value)
                  : value
          }
          for (const key of Object.keys(target)) {
            if (!(key in next)) {
              delete target[key]
              applied.delete(key)
            }
          }
        })
      })
    sync()
    return current.subscribe(sync)
  })
  return { state: () => state.value, commands: () => untrack(() => model().commands) }
}
