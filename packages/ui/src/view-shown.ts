import {
  createContext,
  createEffect,
  createMemo,
  getObserver,
  getOwner,
  runWithOwner,
  untrack,
  useContext,
  type Accessor
} from 'solid-js'

const always = () => true

/**
 * Whether the user can see the view around a component. A host that keeps a view while it shows
 * another one provides this, so that the hidden view can wait.
 */
export const ViewShown = createContext<Accessor<boolean>>(always)

/**
 * Follows a value while the view shows, and keeps the last one while it is hidden. Use it where
 * something that changes often enters a view: the rows of a list, a transcript, a running clock.
 * Only for what the view shows. A command has to read the value itself.
 */
export function whileShown<T>(read: () => T, shown = useContext(ViewShown)): Accessor<T> {
  return createMemo<T>(held => (held === undefined || shown() ? read() : held))
}

/** What each view reads of a shared value, by the accessor that says whether the view shows. */
const held = new WeakMap<Accessor<boolean>, WeakMap<Accessor<unknown>, Accessor<unknown>>>()

/**
 * For the owner of a value that several views follow. A computation in a hidden view keeps the last
 * value and doesn't run again when it changes. It runs once when the view shows again. Event
 * handlers, commands and computations outside of a view always get the current value.
 */
export function heldWhileHidden<T>(read: Accessor<T>): Accessor<T> {
  return () => {
    if (!getObserver() || !getOwner()) return read()
    const shown = useContext(ViewShown)
    if (shown === always) return read()
    let values = held.get(shown)
    if (!values) held.set(shown, (values = new WeakMap()))
    let value = values.get(read) as Accessor<T> | undefined
    if (!value) {
      value = runWithOwner(null, () =>
        createMemo<T>(held => (held === undefined || shown() ? read() : held), { lazy: true })
      )
      values.set(read, value)
    }
    return value()
  }
}

/**
 * A listener for changes that a hidden view collects. `run` gets the last change of each key when
 * the view shows again.
 */
export function collectWhileHidden<T>(
  run: (change: T) => void,
  key: (change: T) => unknown,
  shown = useContext(ViewShown)
): (change: T) => void {
  const waiting = new Map<unknown, T>()
  createEffect(shown, shown => {
    if (!shown) return
    const changes = [...waiting.values()]
    waiting.clear()
    for (const change of changes) untrack(() => run(change))
  })
  return change => {
    if (untrack(shown)) run(change)
    else waiting.set(key(change), change)
  }
}

/**
 * Runs when the view hides, and at once if it already is. Popups close themselves with their view,
 * so this is for what else must not reach the next one, such as a question that is still open.
 * Like an event handler, `run` reads the current values and isn't called again when they change.
 */
export function onViewHidden(run: () => void): void {
  createEffect(useContext(ViewShown), shown => {
    if (!shown) untrack(run)
  })
}
