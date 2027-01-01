import { createSignal, runWithOwner } from '@solidjs/signals'

/**
 * Values that commands read from `now` and components from `read`. Each one has its own signal, so a
 * line in the console reaches only what shows the console.
 */
export function createValues<T extends object>(initial: T) {
  const now = { ...initial }
  const read = {} as { [Key in keyof T]: () => T[Key] }
  const publish = {} as { [Key in keyof T]: (next: T[Key]) => void }
  for (const key of Object.keys(now) as (keyof T)[]) {
    const [value, setValue] = createSignal<unknown>(now[key])
    read[key] = value as () => T[typeof key]
    publish[key] = next => void setValue(() => next)
  }
  return {
    now: now as Readonly<T>,
    read,
    set(patch: Partial<T>) {
      runWithOwner(null, () => {
        for (const key of Object.keys(patch) as (keyof T)[]) {
          const next = patch[key] as T[typeof key]
          if (next === now[key]) continue
          now[key] = next
          publish[key](next)
        }
      })
    }
  }
}
