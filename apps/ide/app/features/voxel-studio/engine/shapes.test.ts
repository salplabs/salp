import { describe, expect, it } from 'vitest'
import {
  brushCells,
  extrudeRegion,
  floodCells,
  lineCells,
  OperationTooLargeError,
  shapeCells,
  strokeCells
} from './shapes'
import type { Box, Cell } from './studioTypes'

const box = (x: number, y: number, z: number): Box => ({
  min: { x: 0, y: 0, z: 0 },
  max: { x: x - 1, y: y - 1, z: z - 1 }
})
const key = (cell: Cell) => `${cell.x},${cell.y},${cell.z}`

describe('shape cells', () => {
  it('fills, hollows and walls boxes', () => {
    expect(shapeCells('box', box(3, 3, 3), { hollow: false, thickness: 1 })).toHaveLength(27)
    expect(shapeCells('box', box(3, 3, 3), { hollow: true, thickness: 1 })).toHaveLength(26)
    // Walls leave the top and bottom open.
    expect(shapeCells('walls', box(3, 2, 3), { hollow: false, thickness: 1 })).toHaveLength(16)
  })

  it('keeps spheres symmetric and makes hollow spheres shells', () => {
    const solid = shapeCells('sphere', box(5, 5, 5), { hollow: false, thickness: 1 })
    const keys = new Set(solid.map(key))
    for (const cell of solid)
      expect(keys.has(key({ x: 4 - cell.x, y: 4 - cell.y, z: 4 - cell.z }))).toBe(true)
    const shell = shapeCells('sphere', box(5, 5, 5), { hollow: true, thickness: 1 })
    expect(shell.length).toBeLessThan(solid.length)
    expect(shell.some(cell => cell.x === 2 && cell.y === 2 && cell.z === 2)).toBe(false)
  })

  it('narrows pyramids and domes toward the top', () => {
    const pyramid = shapeCells('pyramid', box(7, 4, 7), { hollow: false, thickness: 1 })
    const layer = (y: number) => pyramid.filter(cell => cell.y === y).length
    expect(layer(0)).toBeGreaterThan(layer(3))
    const dome = shapeCells('dome', box(7, 4, 7), { hollow: false, thickness: 1 })
    expect(dome.filter(cell => cell.y === 0).length).toBeGreaterThan(
      dome.filter(cell => cell.y === 3).length
    )
  })

  it('rejects operations beyond the limit before allocating', () => {
    expect(() => shapeCells('box', box(512, 512, 512), { hollow: false, thickness: 1 })).toThrow(
      OperationTooLargeError
    )
  })

  it('produces exact shells and solid shapes at negative coordinates', () => {
    const negBox: Box = { min: { x: -6, y: -4, z: -5 }, max: { x: 2, y: 3, z: 1 } }
    for (const kind of ['box', 'walls', 'sphere', 'cylinder', 'dome', 'pyramid'] as const) {
      const solid = shapeCells(kind, negBox, { hollow: false, thickness: 2 })
      const hollow = shapeCells(kind, negBox, { hollow: true, thickness: 2 })
      expect(solid.length).toBeGreaterThan(0)
      expect(hollow.length).toBeGreaterThan(0)
      if (kind !== 'walls') expect(hollow.length).toBeLessThanOrEqual(solid.length)
      const solidKeys = new Set(solid.map(key))
      expect(solidKeys.size).toBe(solid.length)
      for (const cell of hollow) {
        expect(solidKeys.has(key(cell))).toBe(true)
        expect(cell.x).toBeGreaterThanOrEqual(negBox.min.x)
        expect(cell.x).toBeLessThanOrEqual(negBox.max.x)
        expect(cell.y).toBeGreaterThanOrEqual(negBox.min.y)
        expect(cell.y).toBeLessThanOrEqual(negBox.max.y)
        expect(cell.z).toBeGreaterThanOrEqual(negBox.min.z)
        expect(cell.z).toBeLessThanOrEqual(negBox.max.z)
      }
    }
    // Hollow cylinders stay open at top and bottom (y-invariant cross-section).
    const tube = shapeCells('cylinder', box(7, 5, 7), { hollow: true, thickness: 1 })
    const byLayer = (y: number) =>
      tube
        .filter(cell => cell.y === y)
        .map(cell => `${cell.x},${cell.z}`)
        .sort()
    expect(byLayer(0)).toEqual(byLayer(2))
    expect(byLayer(0)).toEqual(byLayer(4))
    expect(byLayer(0)).not.toContain('3,3')
  })
})

describe('brushes, lines and strokes', () => {
  it('builds brush footprints by shape', () => {
    expect(brushCells({ x: 0, y: 0, z: 0 }, 0, 'sphere')).toEqual([{ x: 0, y: 0, z: 0 }])
    expect(brushCells({ x: 0, y: 0, z: 0 }, 1, 'cube')).toHaveLength(27)
    expect(brushCells({ x: 0, y: 0, z: 0 }, 1, 'sphere')).toHaveLength(19)
    expect(brushCells({ x: 0, y: 0, z: 0 }, 2, 'cylinder')).toHaveLength(105)
  })

  it('connects line endpoints without gaps', () => {
    const line = lineCells({ x: 0, y: 0, z: 0 }, { x: 5, y: 2, z: 0 })
    expect(line[0]).toEqual({ x: 0, y: 0, z: 0 })
    expect(line[line.length - 1]).toEqual({ x: 5, y: 2, z: 0 })
    expect(line).toHaveLength(6)
  })

  it('deduplicates thickened lines across negative coordinates', () => {
    const from = { x: -12, y: -6, z: -8 }
    const to = { x: 4, y: 2, z: 6 }
    const thick = lineCells(from, to, 5)
    const keys = new Set(thick.map(key))
    expect(keys.size).toBe(thick.length)

    // Must exactly equal the union of radius-2 sphere brushes along the spine.
    const expected = new Set<string>()
    for (const point of lineCells(from, to, 1)) {
      for (const cell of brushCells(point, 2, 'sphere')) expected.add(key(cell))
    }
    expect(keys).toEqual(expected)
  })

  it('fills fast pointer gaps but starts a new segment on long jumps', () => {
    expect(strokeCells({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 })).toHaveLength(3)
    expect(strokeCells({ x: 0, y: 0, z: 0 }, { x: 100, y: 0, z: 0 })).toEqual([
      { x: 100, y: 0, z: 0 }
    ])
    // Diagonal drags stay face-connected.
    const diagonal = strokeCells({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 3 })
    expect(diagonal).toHaveLength(6)
    let previous = { x: 0, y: 0, z: 0 }
    for (const cell of diagonal) {
      expect(Math.abs(cell.x - previous.x) + Math.abs(cell.z - previous.z)).toBe(1)
      previous = cell
    }
  })
})

describe('flood fill and extrude', () => {
  const floor = new Set(['0,0,0', '1,0,0', '2,0,0', '0,0,1', '5,0,0'])
  const solid = (cell: Cell) => floor.has(key(cell))

  it('floods connected cells only', () => {
    const { cells, truncated } = floodCells({ x: 0, y: 0, z: 0 }, solid)
    expect(cells).toHaveLength(4)
    expect(truncated).toBe(false)
  })

  it('reports truncation at the limit', () => {
    expect(floodCells({ x: 0, y: 0, z: 0 }, () => true, { limit: 10 }).truncated).toBe(true)
  })

  it('handles negative coordinates and large 3D fills without duplicates', () => {
    const seed = { x: -100, y: -32, z: -200 }
    // Bounded 25x25x25 cube (15,625 cells) triggers multiple hash and queue resizes.
    const bounded = floodCells(
      seed,
      cell =>
        cell.x >= seed.x - 12 &&
        cell.x <= seed.x + 12 &&
        cell.y >= seed.y - 12 &&
        cell.y <= seed.y + 12 &&
        cell.z >= seed.z - 12 &&
        cell.z <= seed.z + 12
    )
    expect(bounded.truncated).toBe(false)
    expect(bounded.cells).toHaveLength(25 * 25 * 25)
    expect(new Set(bounded.cells.map(key)).size).toBe(bounded.cells.length)

    // Truncated 3D fill at limit returns exact count and distinct fresh Cell objects.
    const capped = floodCells(seed, () => true, { limit: 4_096 })
    expect(capped.truncated).toBe(true)
    expect(capped.cells).toHaveLength(4_096)
    expect(new Set(capped.cells.map(key)).size).toBe(4_096)
    capped.cells[0]!.x = 999_999
    expect(capped.cells[1]!.x).not.toBe(999_999)
  })

  it('keeps truncated planar fills in their layer on every axis', () => {
    const seed = { x: -50, y: -20, z: -80 }
    for (const plane of ['x', 'y', 'z'] as const) {
      const { cells, truncated } = floodCells(seed, () => true, { plane, limit: 2_000 })
      expect(truncated).toBe(true)
      expect(new Set(cells.map(key)).size).toBe(2_000)
      expect(cells.every(cell => cell[plane] === seed[plane])).toBe(true)
    }
  })

  it('selects the exposed coplanar surface for extrusion', () => {
    const region = extrudeRegion({ x: 0, y: 0, z: 0 }, 'up', solid, cell => !solid(cell))
    expect(region.map(key).sort()).toEqual(['0,0,0', '0,0,1', '1,0,0', '2,0,0'])

    // Negative coordinates on a vertical wall face.
    const wall = new Set(['-5,-2,-3', '-5,-1,-3', '-5,-2,-2'])
    const blocked = new Set(['-4,-1,-3'])
    const east = extrudeRegion(
      { x: -5, y: -2, z: -3 },
      'east',
      cell => wall.has(key(cell)),
      cell => !blocked.has(key(cell))
    )
    expect(east.map(key).sort()).toEqual(['-5,-2,-2', '-5,-2,-3'])
  })
})
