import { createSignal } from '@solidjs/signals'

/** Whether the session still edits, which load it shows, and what it tells the user. */
export function createSessionState() {
  const [error, setError] = createSignal<string | null>(null)
  const [status, setStatus] = createSignal<string | null>(null)
  let phase: 'active' | 'closing' | 'disposed' = 'active'
  let load = 0

  return {
    error,
    setError,
    status,
    setStatus,
    isActive: () => phase === 'active',
    isDisposed: () => phase === 'disposed',
    /** The current load. Work that started under another one is outdated. */
    load: () => load,
    startLoad: () => ++load,
    /** Stops editing. What still arrives is ignored. */
    close: () => void (phase = 'closing'),
    dispose: () => void (phase = 'disposed')
  }
}
export type SessionState = ReturnType<typeof createSessionState>
