export function closedError(): DOMException {
  return new DOMException('World preview resource closed', 'AbortError')
}

export function createWorldMutations(isClosed: () => boolean) {
  const activeMutations = new Set<Promise<unknown>>()
  let exclusive: Promise<void> | null = null

  const settlePending = () => Promise.allSettled([...activeMutations])
  const hasPendingWork = () => activeMutations.size > 0

  function trackMutation<T>(run: () => Promise<T>): Promise<T> {
    if (isClosed()) return Promise.reject(closedError())
    const operation = run()
    activeMutations.add(operation)
    void operation.finally(() => activeMutations.delete(operation)).catch(() => {})
    return operation
  }

  function mutate<T>(run: () => Promise<T>): Promise<T> {
    // Capture admission order. A later Revert may itself be waiting for this
    // mutation, so waiting on the latest barrier would create a cycle.
    const preceding = exclusive
    return trackMutation(async () => {
      if (preceding) {
        await preceding
        if (isClosed()) throw closedError()
      }
      return run()
    })
  }

  // Revert and recovery replace the overlay. Wait only for earlier work,
  // then release later edits and saves even when replacement fails.
  function replaceOverlay(run: () => Promise<boolean>) {
    if (isClosed()) return Promise.reject(closedError())
    const earlier = [...activeMutations]
    const { promise, resolve } = Promise.withResolvers<void>()
    exclusive = promise
    return trackMutation(async () => {
      try {
        if (earlier.length) await Promise.allSettled(earlier)
        if (isClosed()) throw closedError()
        return await run()
      } finally {
        resolve()
        if (exclusive === promise) exclusive = null
      }
    })
  }

  async function flush(): Promise<void> {
    const failures: unknown[] = []
    while (hasPendingWork()) {
      const settled = await settlePending()
      for (const result of settled) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush world edits')
  }

  return { mutate, replaceOverlay, flush, settlePending, hasPendingWork }
}
