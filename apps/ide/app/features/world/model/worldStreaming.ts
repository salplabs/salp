type WorldChunkCoordinate = [number, number]

export function desiredWorldColumns(
  centerX: number,
  centerZ: number,
  radius: number
): WorldChunkCoordinate[] {
  const wanted: WorldChunkCoordinate[] = []
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      if (dx * dx + dz * dz > radius * radius + 1) continue
      wanted.push([centerX + dx, centerZ + dz])
    }
  }
  return wanted
}

/** Coarsest level of detail the world service builds (`salp_world::MAX_WORLD_LOD`). */
export const MAX_WORLD_LOD = 4

/**
 * Level of detail of a region whose nearest point lies `distance` blocks from
 * the camera: full detail (0) inside `detailBlocks`, then one coarser level
 * each time the distance doubles, so cells keep a similar size on screen.
 */
export function worldRegionLod(distance: number, detailBlocks: number): number {
  if (distance <= detailBlocks) return 0
  const level = 1 + Math.floor(Math.log2(distance / Math.max(1, detailBlocks)))
  return Math.min(MAX_WORLD_LOD, Math.max(1, level))
}

/**
 * Coarse regions to show beyond full detail: every occupied region within
 * `farBlocks` of the camera that `detailed` does not already cover, with its
 * level, nearest first.
 */
export function coarseWorldRegions(options: {
  x: number
  z: number
  detailBlocks: number
  farBlocks: number
  regionBlocks: number
  occupied: (regionX: number, regionZ: number) => boolean
  detailed: (regionX: number, regionZ: number) => boolean
  /**
   * The level a region already shows or loads. It is kept while the region
   * lies within a quarter of the boundary distance of the next level, so a
   * camera moving along a boundary does not re-request regions back and forth.
   */
  current?: (regionX: number, regionZ: number) => number | undefined
}): Array<{ x: number; z: number; lod: number; distance: number }> {
  const { x, z, farBlocks, regionBlocks } = options
  const regions: Array<{ x: number; z: number; lod: number; distance: number }> = []
  if (farBlocks <= options.detailBlocks) return regions
  const minX = Math.floor((x - farBlocks) / regionBlocks)
  const maxX = Math.floor((x + farBlocks) / regionBlocks)
  const minZ = Math.floor((z - farBlocks) / regionBlocks)
  const maxZ = Math.floor((z + farBlocks) / regionBlocks)
  const farSquared = farBlocks * farBlocks
  for (let regionX = minX; regionX <= maxX; regionX++) {
    const left = regionX * regionBlocks
    const dx = Math.max(left - x, 0, x - (left + regionBlocks))
    for (let regionZ = minZ; regionZ <= maxZ; regionZ++) {
      const top = regionZ * regionBlocks
      const dz = Math.max(top - z, 0, z - (top + regionBlocks))
      const squared = dx * dx + dz * dz
      if (squared > farSquared) continue
      if (options.detailed(regionX, regionZ) || !options.occupied(regionX, regionZ)) continue
      const distance = Math.sqrt(squared)
      const lod = Math.max(1, worldRegionLod(distance, options.detailBlocks))
      const current = options.current?.(regionX, regionZ)
      regions.push({
        x: regionX,
        z: regionZ,
        lod:
          current !== undefined && keepsLevel(current, lod, distance, options.detailBlocks)
            ? current
            : lod,
        distance
      })
    }
  }
  return regions.sort((a, b) => a.distance - b.distance)
}

/**
 * Whether a region showing `current` keeps it although `distance` asks for
 * the neighboring level `next`: levels change at `detailBlocks · 2ⁿ`, and a
 * region within a quarter of that boundary stays where it is.
 */
function keepsLevel(current: number, next: number, distance: number, detailBlocks: number) {
  if (Math.abs(current - next) !== 1) return current === next
  const boundary = Math.max(1, detailBlocks) * 2 ** (Math.max(current, next) - 1)
  return Math.abs(distance - boundary) < boundary / 4
}
