import { createStore, onSettled, reconcile, untrack, type Store } from 'solid-js'
import type { WorkbenchHost, WorkbenchShellSnapshot } from '../runtime/host'

type ShellStateSource = Pick<WorkbenchHost, 'getSnapshot' | 'subscribe'>

/** Keep the session's plain snapshots behind stable, property-level Solid stores. */
export function useShellState(source: ShellStateSource): Store<WorkbenchShellSnapshot> {
  /** What the store holds, by part. */
  const applied: Partial<WorkbenchShellSnapshot> = { ...untrack(() => source.getSnapshot()) }
  const [state, setState] = createStore({ ...applied } as WorkbenchShellSnapshot)

  onSettled(() => {
    let disposed = false
    const sync = (changed?: Partial<WorkbenchShellSnapshot>) => {
      if (disposed) return
      const next = source.getSnapshot()
      setState(draft => {
        if (!changed)
          for (const key of Object.keys(applied) as Array<keyof WorkbenchShellSnapshot>) {
            if (key in next) continue
            delete applied[key]
            delete (draft as Record<string, unknown>)[key]
          }
        // Incoming session snapshots are immutable per publish, so reference-equal
        // top-level domains can skip recursive reconciliation safely.
        for (const key of Object.keys(changed ?? next) as Array<keyof WorkbenchShellSnapshot>) {
          const nextValue = next[key]
          if (Object.is(applied[key], nextValue)) continue
          ;(applied as Record<string, unknown>)[key] = nextValue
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
