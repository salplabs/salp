import { createSignal, type Signal } from '@solidjs/signals'

import { classifyBedrockFile } from '@salplabs/ide-runtime/browser'
import { normalizeAssetPath } from '~/workbench/editor/documentIdentity'

/** Bedrock file-type cache; each instance keeps its own maps and readers. */
export function createBedrockFileTypeCache() {
  const ids = new Map<string, string | null>()
  const pending = new Map<string, Promise<string | null>>()
  const sources = new Map<string, string>()
  // One signal per path read, so an answer reaches its own readers instead of every explorer row.
  const readers = new Map<string, Signal<number>>()
  const failed = new Set<string>()
  let generation = 0

  const wake = (pathKey: string) => readers.get(pathKey)?.[1](previous => previous + 1)

  async function resolve(path: string, source = ''): Promise<string | null> {
    const epoch = generation
    const pathKey = normalizeAssetPath(path)
    const cached = ids.get(pathKey)
    if ((cached !== undefined || ids.has(pathKey)) && (!source || sources.get(pathKey) === source))
      return cached ?? null
    const inFlight = pending.get(pathKey)
    if (inFlight) {
      const result = await inFlight
      if (epoch !== generation) return null
      return source && sources.get(pathKey) !== source ? resolve(path, source) : result
    }
    const request = classifyBedrockFile(path, source)
      .then(id => {
        if (epoch !== generation) return null
        const changed = (ids.get(pathKey) ?? null) !== id
        ids.set(pathKey, id)
        sources.set(pathKey, source)
        if (changed) wake(pathKey)
        // The classifier answers again, so readers of a failed path may retry. Waking them at the
        // failure itself would repeat a permanent one forever.
        const retry = [...failed]
        failed.clear()
        for (const key of retry) if (key !== pathKey) wake(key)
        return id
      })
      .catch(error => {
        console.warn('Bedrock file classification failed', path, error)
        if (epoch === generation) failed.add(pathKey)
        return null
      })
      .finally(() => {
        if (pending.get(pathKey) === request) pending.delete(pathKey)
      })
    pending.set(pathKey, request)
    return request
  }

  /** What is known of a path already, without asking for it. */
  const known = (path: string) => ids.get(normalizeAssetPath(path))

  function lookup(path: string): string | null {
    const pathKey = normalizeAssetPath(path)
    if (!ids.has(pathKey) && !pending.has(pathKey)) void resolve(path)
    let reader = readers.get(pathKey)
    if (!reader) readers.set(pathKey, (reader = createSignal(0)))
    void reader[0]()
    return ids.get(pathKey) ?? null
  }

  function clear() {
    generation++
    ids.clear()
    pending.clear()
    sources.clear()
    failed.clear()
    for (const pathKey of readers.keys()) wake(pathKey)
    readers.clear()
  }

  return { resolve, lookup, known, clear }
}

/** Default IDE cache; clear on project switch / activation teardown. */
const defaultCache = createBedrockFileTypeCache()

/** Resolve a file type with Rust's BedrockCatalog and retain it for UI reads. */
export async function resolveBedrockFileType(path: string, source = ''): Promise<string | null> {
  return defaultCache.resolve(path, source)
}

/**
 * Reactive cached catalog ID for render-time gates. Unknown paths are queued
 * for Rust classification and report null until the result arrives.
 */
export function bedrockFileType(path: string): string | null {
  return defaultCache.lookup(path)
}

/** The type of a path if it was classified before, else `undefined`. Never starts a request. */
export function knownBedrockFileType(path: string): string | null | undefined {
  return defaultCache.known(path)
}

export function clearBedrockFileTypeCache() {
  defaultCache.clear()
}
