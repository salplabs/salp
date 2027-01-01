import {
  browserStorage,
  readStored,
  removeStored,
  writeStored,
  type PersistentStorage
} from './persistentStorage'

export type PersistentRecordCache<T> = ReturnType<typeof createPersistentRecordCache<T>>
type Entry<T> = { value: T; size: number }
type Options<T> = {
  storage?: PersistentStorage | null
  storageKey: string
  capacity(): number
  validate(value: unknown): T | null
  maxBytes?: number
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const keyValid = (key: unknown): key is string =>
  typeof key === 'string' && key.length > 0 && key.length <= 4096
const count = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.min(10000, Math.floor(value))) : 0

/** Bounded, renderer-neutral JSON values only; live controllers never enter storage. */
export function createPersistentRecordCache<T>(options: Options<T>) {
  const storage = options.storage === undefined ? browserStorage() : options.storage
  const maximumBytes = Number.isFinite(options.maxBytes ?? 262144)
    ? Math.max(64, Math.min(16777216, options.maxBytes ?? 262144))
    : 262144
  const encoder = new TextEncoder()
  const entries = new Map<string, Entry<T>>()
  let bytes = 64
  let loaded = false
  const limit = () => count(options.capacity())
  function encode(key: string, input: unknown): Entry<T> | null {
    try {
      const value = options.validate(input)
      if (value === null) return null
      const json = JSON.stringify({ key, value })
      const size = encoder.encode(json).byteLength + 1
      if (size + 64 > maximumBytes) return null
      const cloned = JSON.parse(json) as Record<string, T>
      if (!Object.hasOwn(cloned, 'value')) return null
      return { value: cloned.value!, size }
    } catch {
      return null
    }
  }
  function remove(key: string) {
    const previous = entries.get(key)
    if (previous) bytes -= previous.size
    entries.delete(key)
  }
  function trim(maximum = limit()) {
    while (entries.size > maximum || bytes > maximumBytes) {
      const first = entries.keys().next().value
      if (first === undefined) break
      remove(first)
    }
  }
  function persist() {
    if (!entries.size) removeStored(storage, options.storageKey)
    else
      writeStored(
        storage,
        options.storageKey,
        JSON.stringify({
          version: 1,
          entries: [...entries].map(([key, entry]) => ({ key, value: entry.value }))
        })
      )
  }
  function read() {
    if (loaded) return
    loaded = true
    try {
      const raw = readStored(storage, options.storageKey)
      if (!raw || raw.length > maximumBytes || encoder.encode(raw).byteLength > maximumBytes) return
      const stored: unknown = JSON.parse(raw)
      if (!record(stored) || stored.version !== 1 || !Array.isArray(stored.entries)) return
      for (const item of stored.entries.slice(-10000)) {
        if (!record(item) || !keyValid(item.key)) continue
        const entry = encode(item.key, item.value)
        if (!entry) continue
        remove(item.key)
        entries.set(item.key, entry)
        bytes += entry.size
        trim()
      }
    } catch {
      /* Corrupt or unavailable optional storage never blocks a view. */
    }
  }
  const clone = (value: T): T => structuredClone(value)
  return {
    load(key: string): T | null {
      read()
      trim()
      const entry = entries.get(key)
      if (!entry) return null
      entries.delete(key)
      entries.set(key, entry)
      return clone(entry.value)
    },
    save(key: string, value: T) {
      if (!keyValid(key)) return
      read()
      const entry = encode(key, value)
      if (!entry) return
      remove(key)
      entries.set(key, entry)
      bytes += entry.size
      trim()
      persist()
    },
    clear(predicate?: (key: string, value: T) => boolean) {
      read()
      for (const [key, entry] of entries)
        if (!predicate || predicate(key, clone(entry.value))) remove(key)
      persist()
    },
    resize(maximum = limit()) {
      read()
      trim(count(maximum))
      persist()
    },
    stats() {
      read()
      trim()
      return { entries: entries.size, capacity: limit() }
    }
  }
}
