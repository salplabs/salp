import { describe, expect, it } from 'vitest'
import { createPackedWorldPickTable, worldPickPaletteAt } from './worldPickTable'

describe('world pick table', () => {
  it('looks up sparse voxels with negative world heights and chunk coordinates', () => {
    const table = createPackedWorldPickTable({
      chunkX: -2,
      chunkZ: 3,
      yBase: -64,
      layerCount: 2,
      picks: new Uint32Array([561, 7, 7951, 9])
    })
    expect(worldPickPaletteAt(table, -31, -62, 51)).toBe(7)
    expect(worldPickPaletteAt(table, -17, -33, 48)).toBe(9)
    expect(worldPickPaletteAt(table, -31, -61, 51)).toBeUndefined()
    expect(table.bounds).toEqual({
      min: { x: -31, y: -62, z: 48 },
      max: { x: -16, y: -32, z: 52 }
    })
  })

  it('reads the packed buffer without copying it', () => {
    const picks = new Uint32Array([1122, 5])
    const table = createPackedWorldPickTable({
      chunkX: 0,
      chunkZ: 0,
      yBase: 0,
      layerCount: 1,
      picks
    })
    expect(table.entries).toBe(picks)
    expect(worldPickPaletteAt(table, 2, 4, 6)).toBe(5)
  })
})
