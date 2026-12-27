import { afterEach } from 'vitest'
import { createLifetime, type Lifetime } from '~/runtime/owner'

export function trackLifetimes(order: 'forward' | 'reverse' = 'forward') {
  const lifetimes: Lifetime[] = []
  afterEach(() => {
    const pending = lifetimes.splice(0)
    if (order === 'reverse') pending.reverse()
    for (const lifetime of pending) lifetime.dispose()
  })
  return () => {
    const lifetime = createLifetime()
    lifetimes.push(lifetime)
    return lifetime
  }
}
