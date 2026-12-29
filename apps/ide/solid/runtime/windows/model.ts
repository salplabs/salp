import { untrack } from 'solid-js'
import type { WindowModel } from '../../windows/contracts'

/** `state` reads the session through getters. Commands never make their caller follow anything. */
export function windowModel<S, C extends object>(state: S, commands: C): WindowModel<S, C> {
  const port = Object.fromEntries(
    Object.entries(commands).map(([key, value]) => [
      key,
      typeof value === 'function'
        ? (...args: unknown[]) => untrack(() => Reflect.apply(value, commands, args))
        : value
    ])
  ) as C
  return { state, commands: port }
}
