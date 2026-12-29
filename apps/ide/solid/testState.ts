import { createStore, flush, reconcile } from 'solid-js'

/** State of a fake model in tests. Like the real ones, an update reaches only the fields it changes. */
export function testState<S extends object>(initial: S) {
  const [store, set] = createStore<{ state: S }>({ state: structuredClone(initial) })
  return {
    get state(): S {
      return store.state
    },
    update(patch: Partial<S>) {
      set(draft => {
        reconcile({ ...draft.state, ...structuredClone(patch) } as S, 'id')(draft.state)
      })
      flush()
    }
  }
}
