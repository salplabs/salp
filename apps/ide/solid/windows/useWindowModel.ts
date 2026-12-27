import { createEffect, createMemo, createStore, reconcile, untrack } from 'solid-js'
import type { WindowModel } from './contracts'
/** Subscribe once per owner; reconcile values so unrelated fields do not restart async reads. */
export function useWindowModel<S extends object, C>(source: () => WindowModel<S, C>) {
  const model = createMemo(source)
  const [state, setState] = createStore<{ value: S }>({
    value: untrack(() => model().getSnapshot())
  })
  createEffect(model, current => {
    const sync = () =>
      untrack(() => {
        const next = current.getSnapshot()
        setState(draft => {
          reconcile(next, 'id')(draft.value)
        })
      })
    sync()
    return current.subscribe(sync)
  })
  return () => state.value
}
