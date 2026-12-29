import {
  createEffect,
  createMemo,
  createRoot,
  createStore,
  flush,
  reconcile,
  untrack
} from 'solid-js'
import { onTestFinished } from 'vitest'
import { whenSettled } from '~/runtime/settled'

/** State of a fake model in tests. Like the real ones, an update reaches only the fields it changes. */
export function testState<S extends object>(initial: S) {
  const [store, set] = createStore<{ state: S }>({ state: structuredClone(initial) })
  return {
    get state(): S {
      return store.state
    },
    update(patch: Partial<S>) {
      set(draft => {
        reconcile({ ...draft.state, ...structuredClone(patch) } as S, 'id')(draft.state)
      })
      flush()
    }
  }
}

/**
 * Follows each value of a `state` on its own, as components do. Gives a function that runs a change
 * and names the values it reached, so a test can say that nothing else updated:
 *
 *     const changed = await followChanges(host.state)
 *     expect(await changed(() => moveCaret(3))).toEqual(['status.cursor'])
 */
export async function followChanges(state: object) {
  const changed = new Set<string>()
  const follow = (part: object, path: string) => {
    for (const key of Object.keys(part)) {
      const read = () => Reflect.get(part, key) as unknown
      const value = untrack(read)
      // The parts of a state are objects of getters; anything else is one value.
      if (
        value instanceof Object &&
        Object.values(Object.getOwnPropertyDescriptors(value)).some(field => field.get)
      )
        follow(value, `${path}${key}.`)
      else createEffect(createMemo(read), () => void changed.add(path + key), { defer: true })
    }
  }
  onTestFinished(
    createRoot(dispose => {
      follow(state, '')
      return dispose
    })
  )
  await whenSettled()
  return async (change: () => unknown) => {
    changed.clear()
    await change()
    await whenSettled()
    return [...changed]
  }
}
