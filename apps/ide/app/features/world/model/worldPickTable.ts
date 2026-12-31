import { WORLD_CHUNK_AXIS } from '@salplabs/protocol'

type WorldPickBounds = {
  min: { x: number; y: number; z: number }
  max: { x: number; y: number; z: number }
}

export type WorldPickTable = {
  chunkX: number
  chunkZ: number
  yBase: number
  height: number
  /** Sorted interleaved `[localVoxelKey, paletteIndex]` entries. */
  entries: Uint32Array
  bounds: WorldPickBounds | null
}

function localKey(x: number, y: number, z: number): number {
  return (y * WORLD_CHUNK_AXIS + z) * WORLD_CHUNK_AXIS + x
}

/**
 * Wrap sorted interleaved local-key/palette entries without walking them.
 * `decodeRegionPicks` already checked that keys strictly increase and stay
 * within the column, and that palette indices exist; bounds are computed on
 * first use, since streaming installs many more tables than it reads bounds.
 */
export function createPackedWorldPickTable(input: {
  chunkX: number
  chunkZ: number
  yBase: number
  layerCount: number
  picks: Uint32Array
}): WorldPickTable {
  if (input.picks.length % 2 !== 0) {
    throw new Error('packed world pick buffer has an invalid length')
  }
  const height = Math.max(0, Math.trunc(input.layerCount) * WORLD_CHUNK_AXIS)
  const count = input.picks.length / 2
  // Keys only grow, so the last one bounds them all.
  if (count && input.picks[input.picks.length - 2]! >= height * WORLD_CHUNK_AXIS * WORLD_CHUNK_AXIS)
    throw new Error('packed world pick buffer contains an out-of-bounds tuple')
  let bounds: WorldPickBounds | null | undefined
  return {
    chunkX: input.chunkX,
    chunkZ: input.chunkZ,
    yBase: input.yBase,
    height,
    entries: input.picks,
    get bounds() {
      if (bounds === undefined) bounds = pickBounds(input)
      return bounds
    }
  }
}

/**
 * Bounds of sorted entries: Y from the first and last keys, X and Z from
 * one bit per occupied coordinate. Keys are `(y * 16 + z) * 16 + x`.
 */
function pickBounds(input: {
  chunkX: number
  chunkZ: number
  yBase: number
  picks: Uint32Array
}): WorldPickBounds | null {
  const picks = input.picks
  if (!picks.length) return null
  let xs = 0
  let zs = 0
  for (let offset = 0; offset < picks.length; offset += 2) {
    const key = picks[offset]!
    xs |= 1 << (key & 15)
    zs |= 1 << ((key >>> 4) & 15)
  }
  const worldX = input.chunkX * WORLD_CHUNK_AXIS
  const worldZ = input.chunkZ * WORLD_CHUNK_AXIS
  return {
    min: {
      x: worldX + 31 - Math.clz32(xs & -xs),
      y: input.yBase + (picks[0]! >>> 8),
      z: worldZ + 31 - Math.clz32(zs & -zs)
    },
    max: {
      x: worldX + 32 - Math.clz32(xs),
      y: input.yBase + (picks[picks.length - 2]! >>> 8) + 1,
      z: worldZ + 32 - Math.clz32(zs)
    }
  }
}

export function worldPickPaletteAt(
  table: WorldPickTable,
  worldX: number,
  worldY: number,
  worldZ: number
): number | undefined {
  const localX = worldX - table.chunkX * WORLD_CHUNK_AXIS
  const localY = worldY - table.yBase
  const localZ = worldZ - table.chunkZ * WORLD_CHUNK_AXIS
  if (
    localX < 0 ||
    localX >= WORLD_CHUNK_AXIS ||
    localY < 0 ||
    localY >= table.height ||
    localZ < 0 ||
    localZ >= WORLD_CHUNK_AXIS
  )
    return undefined
  const target = localKey(localX, localY, localZ)
  let low = 0
  let high = table.entries.length / 2 - 1
  while (low <= high) {
    const middle = (low + high) >>> 1
    const key = table.entries[middle * 2]!
    if (key === target) return table.entries[middle * 2 + 1]
    if (key < target) low = middle + 1
    else high = middle - 1
  }
  return undefined
}
