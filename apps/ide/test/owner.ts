import { createLifetime } from '~/runtime/owner'
import { setImmediate } from 'node:timers'
import { flush } from 'solid-js'

/** Mount a canonical controller under its actual Solid lifetime, without a renderer. */
export function mountOwner<T>(setup: () => T) {
  const scope = createLifetime()
  const value = scope.run(setup)!
  flush()
  return { value, unmount: () => scope.dispose() }
}
export async function flushPromises() {
  flush()
  await new Promise<void>(resolve => setImmediate(resolve))
  flush()
}
