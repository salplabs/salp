import {
  createRoot,
  getOwner,
  isDisposed,
  onCleanup,
  onSettled,
  runWithOwner,
  type Owner
} from '@solidjs/signals'

/**
 * Await native graph settlement; retirement resolves undefined without apply.
 * Owned calls belong in setup/compute, where native child roots are allowed. From
 * onSettled/createTrackedEffect, pass a captured setup owner or { owner: null }.
 * Put owner-bound continuations in apply; an await alone is not a lifetime guard.
 */
export function whenSettled<T = void>(
  apply?: () => T,
  options?: { owner?: Owner | null }
): Promise<T | void> {
  const owner = options?.owner === undefined ? getOwner() : options.owner
  if (owner && isDisposed(owner)) return Promise.resolve(undefined)
  return new Promise((resolve, reject) => {
    const invoke = () => {
      try {
        resolve(apply?.())
      } catch (cause) {
        reject(cause)
      }
    }
    // Effect apply and event callbacks have no owner. Keep their native one-shot
    // path; allocating a root in effect apply is forbidden by Solid.
    if (!owner) {
      runWithOwner(null, () => onSettled(invoke))
      return
    }
    runWithOwner(owner, () =>
      createRoot(dispose => {
        let pending = true
        onCleanup(() => {
          if (pending) {
            pending = false
            resolve(undefined)
          }
        })
        onSettled(() => {
          if (!pending) return
          pending = false
          try {
            invoke()
          } finally {
            dispose()
          }
        })
      })
    )
  })
}
