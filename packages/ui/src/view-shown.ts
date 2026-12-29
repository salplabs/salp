import { createContext, createMemo, useContext, type Accessor } from 'solid-js'

/**
 * Whether the user can see the view around a component. A host that keeps a view while it shows
 * another one provides this, so that the hidden view can wait.
 */
export const ViewShown = createContext<Accessor<boolean>>(() => true)

/**
 * Follows a value while the view shows, and keeps the last one while it is hidden. Use it where
 * something that changes often enters a view: the rows of a list, a transcript, a running clock.
 * Only for what the view shows. A command has to read the value itself.
 */
export function whileShown<T>(read: () => T): Accessor<T> {
  const shown = useContext(ViewShown)
  return createMemo<T>(held => (held === undefined || shown() ? read() : held))
}
