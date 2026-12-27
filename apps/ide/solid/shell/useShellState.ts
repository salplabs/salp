import { createStore, onSettled, reconcile, untrack, type Store } from 'solid-js'
import type { WorkbenchHost, WorkbenchShellSnapshot } from '../runtime/host'

type ShellStateSource = Pick<WorkbenchHost, 'getSnapshot' | 'subscribe'>

/** Keep the session's plain snapshots behind stable, property-level Solid stores. */
export function useShellState(source: ShellStateSource): Store<WorkbenchShellSnapshot> {
  let previous = untrack(() => source.getSnapshot())
  const [state, setState] = createStore(previous)

  onSettled(() => {
    let disposed = false
    const sync = () => {
      if (disposed) return
      const next = source.getSnapshot()
      if (Object.is(previous, next)) return
      const prev = previous
      previous = next
      setState(draft => {
        for (const key of Object.keys(prev) as Array<keyof WorkbenchShellSnapshot>) {
          if (!(key in next)) {
            delete (draft as Record<string, unknown>)[key]
          }
        }
        // Incoming session snapshots are immutable per publish, so reference-equal
        // top-level domains can skip recursive reconciliation safely.
        for (const key of Object.keys(next) as Array<keyof WorkbenchShellSnapshot>) {
          const nextValue = next[key]
          if (Object.is(prev[key], nextValue)) continue
          const current = draft[key]
          if (
            current &&
            nextValue &&
            typeof current === 'object' &&
            typeof nextValue === 'object' &&
            Array.isArray(current) === Array.isArray(nextValue)
          ) {
            reconcile(nextValue, 'id')(current)
          } else {
            ;(draft as Record<string, unknown>)[key] = nextValue
          }
        }
      })
    }
    // Subscribe before pulling again: the owner may have changed since creation.
    const unsubscribe = source.subscribe(sync)
    sync()
    return () => {
      disposed = true
      unsubscribe()
    }
  })

  return state
}
