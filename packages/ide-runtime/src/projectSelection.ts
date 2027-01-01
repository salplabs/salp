/** Owns project activation requests and waits for the previous project's close. */
export function createProjectSelection<T>(ports: {
  current(): T | null
  publish(project: T | null): void
  release(project: T): Promise<void>
  /** Asks whether `next`, which is ready, may replace the current project. */
  confirmReplace?(next: T): Promise<boolean>
  /** Drain authored-project resources before an admitted replacement becomes visible.
   * Also runs with a null current after a preceding transition retained resources.
   * Releasing an obsolete prepared candidate never invokes this hook.
   */
  beforeReleaseCurrent?(current: T | null, next: T | null): Promise<void>
}) {
  let generation = 0
  let closing: Promise<void> = Promise.resolve()

  function releaseCurrent(next: T | null): Promise<void> {
    const current = ports.current()
    // Revoke old project operations immediately, before asynchronous draining.
    ports.publish(null)
    if (current || ports.beforeReleaseCurrent) {
      const previous = closing
      const release = previous
        .catch(() => undefined)
        .then(async () => {
          const errors: unknown[] = []
          try {
            await ports.beforeReleaseCurrent?.(current, next)
          } catch (error) {
            errors.push(error)
          }
          // Session release must still run if draining project resources failed.
          if (current) {
            try {
              await ports.release(current)
            } catch (error) {
              errors.push(error)
            }
          }
          if (errors.length) throw new AggregateError(errors, 'Could not release project resources')
        })
      closing = Promise.allSettled([previous, release]).then(results => {
        const errors = results
          .filter(result => result.status === 'rejected')
          .map(result => result.reason)
        if (errors.length) throw new AggregateError(errors, 'Could not close project')
      })
      const pending = closing
      const reset = () => {
        if (closing === pending) closing = Promise.resolve()
      }
      void pending.then(reset, reset)
    }
    return closing
  }

  return {
    begin() {
      const request = ++generation
      const isLatest = () => request === generation
      return async (project: T): Promise<boolean> => {
        let isAdmitted = isLatest()
        try {
          if (isAdmitted && ports.confirmReplace)
            isAdmitted = (await ports.confirmReplace(project)) && isLatest()
          if (isAdmitted) await releaseCurrent(project)
        } catch (error) {
          try {
            await ports.release(project)
          } catch (releaseError) {
            throw new AggregateError([error, releaseError], 'Could not activate or release project')
          }
          throw error
        }
        if (!isAdmitted || !isLatest()) {
          await ports.release(project)
          return false
        }
        ports.publish(project)
        return true
      }
    },
    async close() {
      generation++
      await releaseCurrent(null)
    }
  }
}
