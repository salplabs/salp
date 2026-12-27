type FlushableResource = {
  flush?(): Promise<void>
  hasPendingWork?(): boolean
}

// Pane queues can outlive their presentation. Keep their accepted work owned
// by the resource until a workspace/tab barrier has observed its outcome.
const pending = new WeakMap<object, Set<Promise<unknown>>>()

export function trackResourceWork<T>(resource: FlushableResource, work: Promise<T>): Promise<T> {
  let jobs = pending.get(resource)
  if (!jobs) {
    jobs = new Set()
    pending.set(resource, jobs)
  }
  jobs.add(work)
  const retained = jobs
  void work.then(
    () => retained.delete(work),
    () => {
      // Preserve a failure until the next barrier, even if the pane has already
      // reported it locally. Unmount must not hide it from project shutdown.
    }
  )
  return work
}

/** Accepted pane work is edit admission; initial resource reads are not. */
export function hasTrackedResourceWork(resource: FlushableResource): boolean {
  return Boolean(pending.get(resource)?.size)
}

export function hasPendingResourceWork(resource: FlushableResource): boolean {
  return Boolean(pending.get(resource)?.size || resource.hasPendingWork?.())
}

export async function flushResourceWork(resource: FlushableResource): Promise<void> {
  const failures = new Set<unknown>()
  do {
    const jobs = pending.get(resource)
    while (jobs?.size) {
      const batch = [...jobs]
      const results = await Promise.allSettled(batch)
      for (let index = 0; index < results.length; index++) {
        jobs.delete(batch[index]!)
        const result = results[index]!
        if (result.status === 'rejected') failures.add(result.reason)
      }
    }
    try {
      await resource.flush?.()
    } catch (cause) {
      failures.add(cause)
    }
  } while (pending.get(resource)?.size)
  if (failures.size === 1) throw failures.values().next().value
  if (failures.size) throw new AggregateError(failures, 'Could not flush resource work')
}
