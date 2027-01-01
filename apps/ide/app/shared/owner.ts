import {
  createRoot,
  getOwner,
  isDisposed,
  onCleanup,
  runWithOwner,
  untrack,
  type Owner
} from '@solidjs/signals'

/** An explicit canonical lifetime. It owns roots, not state or scheduling. */
export type Lifetime = {
  readonly owner: Owner
  readonly active: boolean
  run<T>(setup: () => T): T
  dispose(): void
}

export function createLifetime(parent: Owner | null = getOwner()): Lifetime {
  return runWithOwner(parent, () =>
    createRoot(dispose => {
      const owner = getOwner()!
      let active = true
      onCleanup(() => {
        active = false
      })
      return {
        owner,
        get active() {
          return active && !isDisposed(owner)
        },
        run<T>(setup: () => T): T {
          if (!active || isDisposed(owner)) throw new Error('Canonical owner has been disposed.')
          return runWithOwner(owner, () => untrack(setup))
        },
        dispose() {
          if (!active) return
          active = false
          dispose()
        }
      }
    })
  )
}
