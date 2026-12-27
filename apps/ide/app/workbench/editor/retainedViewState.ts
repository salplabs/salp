import { createStore, reconcile, runWithOwner, type Store } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'

/** Copy portable drafts while retaining opaque handles and accessor identities. */
function copy<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copy) as T
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype)
    return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)])) as T
}

/** Canonical tab state and its native presentation, owned independently of panes. */
export function createRetainedViewState<T extends Record<string, unknown>>(create: () => T) {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() => {
      let current = copy(create())
      const [state, setState] = createStore(copy(current) as Record<string, unknown>)
      const replace = (next: T) => {
        if (!lifetime.active) return
        current = copy(next)
        const publication = copy(current)
        // This is an explicit canonical command. Native publication remains batched.
        runWithOwner(null, () => setState(draft => reconcile(publication)(draft)))
      }
      return {
        state: state as unknown as Store<T>,
        snapshot: (): Readonly<T> => current,
        update(edit: (draft: T) => T | void): void {
          if (!lifetime.active) return
          const draft = copy(current)
          replace(edit(draft) ?? draft)
        },
        replace,
        dispose: () => lifetime.dispose()
      }
    })
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}
