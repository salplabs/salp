type Entry = {
  duration: number
  remaining: number
  started: number
  timer?: ReturnType<typeof setTimeout>
  paused: Set<string>
}
/** Timer state only; the canonical notification queue owns admission and removal. */
export function createToastTimers(expire: (id: string | number) => void, changed: () => void) {
  const entries = new Map<string | number, Entry>()
  const schedule = (id: string | number, state: Entry) => {
    state.started = Date.now()
    if (Number.isFinite(state.remaining))
      state.timer = setTimeout(() => expire(id), state.remaining)
  }
  return {
    set(id: string | number, duration: number) {
      const paused = entries.get(id)?.paused ?? new Set<string>()
      this.delete(id)
      const state: Entry = { duration, remaining: duration, started: Date.now(), paused }
      entries.set(id, state)
      if (duration > 0 && !paused.size) schedule(id, state)
    },
    delete(id: string | number) {
      clearTimeout(entries.get(id)?.timer)
      entries.delete(id)
    },
    pause(id: string | number, reason: string) {
      const state = entries.get(id)
      if (!state || state.paused.has(reason)) return
      if (!state.paused.size) {
        clearTimeout(state.timer)
        state.remaining = Math.max(0, state.remaining - (Date.now() - state.started))
      }
      state.paused.add(reason)
      changed()
    },
    resume(id: string | number, reason: string) {
      const state = entries.get(id)
      if (!state || !state.paused.delete(reason) || state.paused.size) return
      if (state.duration > 0) schedule(id, state)
      changed()
    },
    progress(id: string | number) {
      const state = entries.get(id)
      if (!state || !Number.isFinite(state.duration) || state.duration <= 0) return undefined
      return Math.max(
        0,
        ((state.remaining - (state.paused.size ? 0 : Date.now() - state.started)) /
          state.duration) *
          100
      )
    },
    dispose() {
      for (const entry of entries.values()) clearTimeout(entry.timer)
      entries.clear()
    }
  }
}
