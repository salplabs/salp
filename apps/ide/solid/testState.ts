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
 * A fake model in tests: `actions` are its functions, and everything else is an accessor of the
 * current `values`. Those named in `stores` are values themselves, as a store is.
 */
export function testModel<M extends object>(
  values: () => object,
  actions: { [K in keyof M]?: unknown } = {},
  stores: readonly (keyof M)[] = []
) {
  return new Proxy(actions, {
    get: (own, key) =>
      // Solid looks at what a memo returns for these, to tell a promise or an iterable.
      typeof key === 'symbol' || key === 'then'
        ? undefined
        : stores.includes(key as keyof M)
          ? Reflect.get(values(), key)
          : (Reflect.get(own, key) ?? (() => Reflect.get(values(), key)))
  }) as unknown as M
}

/**
 * Follows each getter or function of a `state` on its own, as components do. Gives a function that runs a change
 * and names the values it reached, so a test can say that nothing else updated:
 *
 *     const changed = await followChanges(host.state)
 *     expect(await changed(() => moveCaret(3))).toEqual(['status.cursor'])
 */
export async function followChanges(state: object) {
  const changed = new Set<string>()
  const follow = (part: object, path: string) => {
    for (const key of Object.keys(part)) {
      const read = () => {
        const value = Reflect.get(part, key) as unknown
        return typeof value === 'function' ? (value() as unknown) : value
      }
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
