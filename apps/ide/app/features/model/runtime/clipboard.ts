import { createSignal, onCleanup, type Signal } from '@solidjs/signals'

const values = new Map<string, unknown>()
const listeners = new Map<string, Set<(value: unknown) => void>>()
/** Clipboard commands own shared values; native signals publish them to live editors. */
export function sharedModelClipboard<T>(key: string): Signal<T | null> {
  const [read, publish] = createSignal<T | null>(() => (values.get(key) as T) ?? null)
  const subscribers = listeners.get(key) ?? new Set<(value: unknown) => void>()
  listeners.set(key, subscribers)
  const receive = (value: unknown) => {
    publish(() => value as T | null)
  }
  subscribers.add(receive)
  onCleanup(() => {
    subscribers.delete(receive)
  })
  const write = (next: T | null | ((value: T | null) => T | null)) => {
    const value =
      typeof next === 'function'
        ? (next as (value: T | null) => T | null)((values.get(key) as T) ?? null)
        : next
    if (!Object.is(values.get(key), value)) {
      values.set(key, value)
      for (const receive of subscribers) receive(value)
    }
    return value
  }
  return [read, write as Signal<T | null>[1]]
}
