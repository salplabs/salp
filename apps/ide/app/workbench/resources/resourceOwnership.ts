/**
 * Feature editors should release through these patterns rather than ad hoc maps.
 */
export type OwnedHandle = {
  release(): void
}

/** Release every handle, aggregating failures while still attempting each release. */
export function releaseAll(handles: Iterable<OwnedHandle>): void {
  const errors: unknown[] = []
  for (const handle of handles) {
    try {
      handle.release()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Failed to release owned resources')
  }
}
