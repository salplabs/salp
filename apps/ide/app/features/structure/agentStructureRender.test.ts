import { describe, expect, it } from 'vite-plus/test'
import type { StructureGrid } from '~/workbench/agent/tools/structureToolkit'
import { blockColor, isometricFaces, orthographicPixels } from './agentStructureRender'

const palette = [
  { name: 'minecraft:air', states: {}, version: 1 },
  { name: 'minecraft:stone', states: {}, version: 1 },
  { name: 'minecraft:glass', states: {}, version: 1 }
]
function filled(x: number, y: number, z: number, block = 1): StructureGrid {
  return {
    size: [x, y, z],
    palette,
    cells: new Int32Array(x * y * z).fill(block),
    jigsaws: [],
    entities: []
  }
}

describe('agent structure rendering', () => {
  it('draws only exposed faces of a solid cube', () => {
    // A 2×2×2 cube shows 4 tiles on each of its three visible sides.
    expect(isometricFaces(filled(2, 2, 2), false)).toHaveLength(12)
    expect(isometricFaces(filled(2, 2, 2), true)).toHaveLength(12)
  })

  it('cuts above a level and shows faces behind translucent blocks', () => {
    expect(isometricFaces(filled(1, 3, 1), false, undefined, 0)).toHaveLength(3)
    const grid = filled(2, 1, 1)
    grid.cells[1 * 1 + 0] = 2
    // Stone behind glass keeps its east face.
    expect(isometricFaces(grid, false).filter(face => face.color[3] === 255)).toHaveLength(3)
  })

  it('maps top views like InspectStructure slices: north up, x to the right', () => {
    const grid = filled(3, 1, 2, 0)
    grid.cells[(2 * 1 + 0) * 2 + 1] = 1
    const { width, height, pixels } = orthographicPixels(grid, 'top')
    expect([width, height]).toEqual([3, 2])
    const lit = [...Array(width * height).keys()].filter(pixel => pixels[pixel * 4 + 3] === 255)
    expect(lit).toEqual([1 * width + 2])
  })

  it('gives every block a stable color and marks glass translucent', () => {
    expect(blockColor('minecraft:glass')[3]).toBeLessThan(255)
    expect(blockColor('salp:crystal')).toEqual([146, 180, 100, 255])
    expect(blockColor('minecraft:spruce_planks')).not.toEqual(blockColor('minecraft:oak_planks'))
  })

  it('composites orthographic glass over blocks behind it', () => {
    const glass = orthographicPixels(filled(1, 1, 1, 2), 'top').pixels
    expect(glass[3]).toBe(150)
    const grid = filled(1, 2, 1)
    grid.cells[1] = 2
    const layered = orthographicPixels(grid, 'top').pixels
    expect(layered[3]).toBe(255)
    expect(layered.slice(0, 3)).not.toEqual(glass.slice(0, 3))
    expect(layered[0]).toBeLessThan(glass[0]!)
  })

  it('handles long thin structures without scanning empty sum planes', () => {
    expect(isometricFaces(filled(1, 4096, 1), false)).toHaveLength(8193)
    expect(isometricFaces(filled(4096, 1, 1), true)).toHaveLength(8193)
  })
})
