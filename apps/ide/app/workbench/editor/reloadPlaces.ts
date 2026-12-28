import type { SerializedTabState, TextPlace } from './tabState'

const KEY = 'salp-text-places'

/** Of this window, and only until it closes. */
function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null
  } catch {
    return null
  }
}

/**
 * Scrolling and moving the caret do not write to the journal, which would encode every draft. A
 * page that goes away has no time for that either, so it leaves only its places, all at once.
 */
export function leavePlaces(project: string, places: Record<string, TextPlace>): void {
  try {
    storage()?.setItem(KEY, JSON.stringify({ project, places }))
  } catch {
    // Without room, the places of the journal are used.
  }
}

/** Puts the places that this window left into the states of the journal, which are older. */
export function withLeftPlaces(
  project: string,
  states: Record<string, SerializedTabState>
): Record<string, SerializedTabState> {
  try {
    const left = JSON.parse(storage()?.getItem(KEY) ?? 'null') as {
      project: string
      places: Record<string, TextPlace>
    } | null
    if (left?.project !== project) return states
    storage()!.removeItem(KEY)
    const merged = { ...states }
    for (const [id, place] of Object.entries(left.places)) {
      const state = states[id]
      if (state && state.value && typeof state.value === 'object')
        merged[id] = { ...state, value: Object.assign({}, state.value, place) }
    }
    return merged
  } catch {
    return states
  }
}
