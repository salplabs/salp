import { describe, expect, it } from 'vitest'
import {
  MAX_WORLD_LOD,
  coarseWorldRegions,
  desiredWorldColumns,
  worldRegionLod
} from './worldStreaming'

describe('world streaming geometry', () => {
  it('builds the radius-10 disk without duplicate columns', () => {
    const columns = desiredWorldColumns(0, 0, 10)
    expect(columns).toHaveLength(325)
    expect(new Set(columns.map(([x, z]) => `${x},${z}`)).size).toBe(325)
  })
})

describe('world levels of detail', () => {
  it('doubles the cell size each time the distance doubles', () => {
    expect(worldRegionLod(10, 48)).toBe(0)
    expect(worldRegionLod(48, 48)).toBe(0)
    expect(worldRegionLod(60, 48)).toBe(1)
    expect(worldRegionLod(100, 48)).toBe(2)
    expect(worldRegionLod(200, 48)).toBe(3)
    expect(worldRegionLod(400, 48)).toBe(4)
    expect(worldRegionLod(100_000, 48)).toBe(MAX_WORLD_LOD)
  })

  it('lists occupied coarse regions outside full detail, nearest first', () => {
    const regions = coarseWorldRegions({
      x: 32,
      z: 32,
      detailBlocks: 48,
      farBlocks: 256,
      regionBlocks: 64,
      occupied: (x, z) => !(x === 2 && z === 0),
      detailed: (x, z) => x === 0 && z === 0
    })
    expect(regions.some(region => region.x === 0 && region.z === 0)).toBe(false)
    expect(regions.some(region => region.x === 2 && region.z === 0)).toBe(false)
    expect(regions[0]!.distance).toBeLessThanOrEqual(regions[regions.length - 1]!.distance)
    expect(regions.every(region => region.lod >= 1 && region.lod <= MAX_WORLD_LOD)).toBe(true)
    expect(regions.every(region => region.distance <= 256)).toBe(true)
    expect(
      coarseWorldRegions({
        x: 0,
        z: 0,
        detailBlocks: 48,
        farBlocks: 32,
        regionBlocks: 64,
        occupied: () => true,
        detailed: () => false
      })
    ).toEqual([])
  })

  it('keeps a region level near a level boundary', () => {
    // Level 2 starts at 2 × 48 = 96 blocks; region (2, 0) lies 101 blocks away.
    const plan = (current?: number) =>
      coarseWorldRegions({
        x: 27,
        z: 32,
        detailBlocks: 48,
        farBlocks: 256,
        regionBlocks: 64,
        occupied: () => true,
        detailed: (x, z) => x === 0 && z === 0,
        current: () => current
      }).find(region => region.x === 2 && region.z === 0)!
    expect(plan().lod).toBe(2)
    expect(plan(1).lod).toBe(1)
    expect(plan(3).lod).toBe(2)
  })
})
