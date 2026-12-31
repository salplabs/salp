import { createSignal } from '@solidjs/signals'
import { createLifetime } from './owner'

/** A part of the workbench whose code loads after the first editor shows, or when it is needed. */
export type LatePart<T> = {
  /** The part, or null until it is there. */
  (): T | null
  /** Loads it the first time. A command waits for this, so its first press works. */
  load(): Promise<T>
}

/**
 * `load` imports the code and returns what creates the part. That runs once, and lives as long as
 * the owner that called this.
 */
export function createLatePart<T extends object>(load: () => Promise<() => T>): LatePart<T> {
  const lifetime = createLifetime()
  const [part, setPart] = createSignal<T | null>(null)
  let loading: Promise<T> | undefined
  async function start() {
    const create = await load()
    // Whoever waits for a part of a closed workbench has nothing left to do.
    if (!lifetime.active) return new Promise<never>(() => {})
    const created = lifetime.run(create)
    setPart(() => created)
    return created
  }
  return Object.assign(part, {
    load: () =>
      (loading ??= start().catch(cause => {
        // The next one who needs it tries again.
        loading = undefined
        throw cause
      }))
  })
}
