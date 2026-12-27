export type Disposable = () => void

/** Release in reverse order, preserving an initiating failure before cleanup errors. */
export function disposeAll(disposers: Disposable[], errors: unknown[] = []): void {
  while (disposers.length) {
    const dispose = disposers.pop()!
    try {
      dispose()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Disposable cleanup failed')
}
