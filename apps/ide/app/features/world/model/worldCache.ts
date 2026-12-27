import type { WorldChunkOutcome } from '@salpland/ide-runtime/protocol'

const WORLD_PREVIEW_CACHE_CAPACITY = 512

export type WorldLoadedChunk = {
  key: string
  x: number
  z: number
  outcome: WorldChunkOutcome
}

/** Update the visible-preview cache using insertion order as an LRU policy. */
export function updateWorldChunkCache(
  current: Map<string, WorldLoadedChunk>,
  outcomes: readonly WorldChunkOutcome[],
  capacity = WORLD_PREVIEW_CACHE_CAPACITY
): Map<string, WorldLoadedChunk> {
  for (const outcome of outcomes) {
    const key = `${outcome.x},${outcome.z}`
    current.delete(key)
    current.set(key, { key, x: outcome.x, z: outcome.z, outcome })
  }
  while (current.size > capacity) {
    const oldest = current.keys().next().value
    if (oldest === undefined) break
    current.delete(oldest)
  }
  return current
}
