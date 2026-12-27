import { untrack, type Owner } from '@solidjs/signals'
import { createLifetime } from '../../../app/runtime/owner'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { NativePaneAdapterInput } from './nativePaneInput'

/** Owns presentation connections and subscriptions for one admitted session. */
export function createNativePaneOwner(
  input: NativePaneAdapterInput,
  session: EditorSession,
  key: string,
  publishHandle: (handle: EditorPaneHandle | null) => void,
  parent: Owner | null
) {
  const lifetime = createLifetime(parent)
  const listeners = new Set<() => void>()
  type Connection = { presentation: EditorPaneHandle; panels: EditorSession['panels'] }
  let connected: Connection | null = null
  // Departing views capture their state before explicit retirement, even when
  // their reactive parent has already started disposing.
  let active = true
  const current = () => untrack(() => active && input.isCurrent(session, key))
  return {
    get active() {
      return active
    },
    run: lifetime.run,
    current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publish() {
      for (const listener of listeners) listener()
    },
    connect(presentation: EditorPaneHandle, panels?: EditorSession['panels']) {
      if (!current()) return () => {}
      if (connected?.panels && session.panels === connected.panels) delete session.panels
      const connection = { presentation, panels }
      connected = connection
      publishHandle(presentation)
      if (panels) session.panels = panels
      return () => {
        if (connected !== connection) return
        connected = null
        publishHandle(null)
        if (panels && session.panels === panels) delete session.panels
      }
    },
    persistTransientState() {
      return connected?.presentation.persistTransientState?.()
    },
    dispose() {
      if (!active) return
      active = false
      const connection = connected
      connected = null
      if (connection?.panels && session.panels === connection.panels) delete session.panels
      try {
        lifetime.dispose()
      } finally {
        listeners.clear()
      }
    }
  }
}
