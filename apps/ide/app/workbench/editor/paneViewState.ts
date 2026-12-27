import type { EditorSession } from './editorDefinitions'

const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value))

/**
 * View state handed to a pane. Retained tab state is read-only outside its
 * canonical command, so direct pane assignments are routed through
 * `updateViewState` instead of being dropped.
 */
export function paneViewState(
  session: Pick<EditorSession, 'viewState' | 'updateViewState' | 'snapshotViewState'>
): Record<string, unknown> {
  const { viewState } = session
  const current = () => (session.snapshotViewState?.() ?? viewState) as Record<string, unknown>
  return new Proxy(viewState as Record<string, unknown>, {
    get(store, key) {
      // Subscribe through the store, but return the latest canonical value.
      const tracked = Reflect.get(store, key)
      const latest = current()
      return Object.hasOwn(latest, key) ? latest[key as string] : tracked
    },
    has: (_store, key) => key in current(),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor(store, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(current(), key)
      return descriptor && { ...descriptor, configurable: true }
    },
    set(_store, key, value) {
      if (typeof key !== 'string') return false
      session.updateViewState?.(draft => {
        draft[key] = clone(value)
      })
      return true
    },
    deleteProperty(_store, key) {
      if (typeof key !== 'string') return false
      session.updateViewState?.(draft => {
        delete draft[key]
      })
      return true
    }
  })
}
