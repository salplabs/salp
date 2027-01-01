/** Small platform boundary for persisted IDE state.
 *
 * Keeping storage access here gives tests a single seam for corrupt or
 * unavailable browser storage.
 */
export type PersistentStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function browserStorage(): PersistentStorage | null {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) return null
  try {
    return globalThis.localStorage
  } catch {
    return null
  }
}

export function readStored(storage: PersistentStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null
  } catch {
    return null
  }
}

export function writeStored(storage: PersistentStorage | null, key: string, value: string): void {
  try {
    storage?.setItem(key, value)
  } catch {
    // Storage can be unavailable or quota-limited; preferences are optional.
  }
}

export function removeStored(storage: PersistentStorage | null, key: string): void {
  try {
    storage?.removeItem(key)
  } catch {
    // Preferences must never prevent the IDE from opening.
  }
}
