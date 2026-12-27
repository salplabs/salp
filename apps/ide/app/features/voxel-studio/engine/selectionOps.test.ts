import { describe, expect, it } from 'vitest'
import {
  clipboardFromCells,
  fillEdits,
  hollowEdits,
  placementEdits,
  replaceEdits,
  stackEdits,
  transformClipboard,
  wallEdits
} from './selectionOps'
import { AIR, type Box, type StudioBlock } from './studioTypes'

const stone: StudioBlock = { name: 'minecraft:stone', states: {}, version: 1 }
const dirt: StudioBlock = { name: 'minecraft:dirt', states: {}, version: 1 }
const stairs: StudioBlock = {
  name: 'minecraft:oak_stairs',
  states: { weirdo_direction: 0 },
  version: 1
}
const cube: Box = { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } }

describe('selection operations', () => {
  it('fills, hollows and builds walls', () => {
    expect(fillEdits(cube, stone)).toHaveLength(27)
    expect(hollowEdits(cube)).toEqual([{ x: 1, y: 1, z: 1, block: null }])
    expect(wallEdits(cube, stone)).toHaveLength(24)
  })

  it('replaces only matching blocks', () => {
    const cells = [
      { x: 0, y: 0, z: 0, block: stone },
      { x: 1, y: 0, z: 0, block: dirt },
      { x: 2, y: 0, z: 0, block: AIR }
    ]
    expect(replaceEdits(cells, dirt, stone)).toEqual([{ x: 1, y: 0, z: 0, block: stone }])
    expect(replaceEdits(cells, null, dirt)).toHaveLength(2)
  })

  it('rotates clipboards with their block states', () => {
    const clipboard = clipboardFromCells(
      [
        { x: 5, y: 0, z: 5, block: stairs },
        { x: 6, y: 0, z: 5, block: stone }
      ],
      { min: { x: 5, y: 0, z: 5 }, max: { x: 6, y: 0, z: 5 } }
    )
    const rotated = transformClipboard(clipboard, 'rotate')
    expect(rotated.size).toEqual({ x: 1, y: 1, z: 2 })
    expect(
      rotated.blocks.find(entry => entry.block.name === 'minecraft:oak_stairs')?.block.states
        .weirdo_direction
    ).not.toBe(0)
    expect(
      transformClipboard(
        transformClipboard(transformClipboard(rotated, 'rotate'), 'rotate'),
        'rotate'
      ).blocks.map(entry => [entry.dx, entry.dz])
    ).toEqual(clipboard.blocks.map(entry => [entry.dx, entry.dz]))
  })

  it('skips air when placing unless requested', () => {
    const clipboard = clipboardFromCells(
      [
        { x: 0, y: 0, z: 0, block: AIR },
        { x: 1, y: 0, z: 0, block: stone }
      ],
      { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } }
    )
    expect(placementEdits(clipboard, { x: 10, y: 0, z: 0 }, false)).toEqual([
      { x: 11, y: 0, z: 0, block: stone, voxelData: {} }
    ])
    expect(placementEdits(clipboard, { x: 10, y: 0, z: 0 }, true)).toHaveLength(2)
  })

  it('stacks copies next to the selection', () => {
    const cells = [{ x: 0, y: 0, z: 0, block: stone }]
    const edits = stackEdits(
      cells,
      { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      { x: 0, y: 1, z: 0 },
      3,
      false
    )
    expect(edits.map(edit => edit.y)).toEqual([1, 2, 3])
  })

  it('composes copy, rotation, mirroring and placement for opaque NBT without mutating it', () => {
    const voxelData = { positionData: [10, 0, 0], entities: [[10, 1, 2]] }
    const clip = clipboardFromCells([{ x: -17, y: 64, z: 5, block: stone, voxelData }], {
      min: { x: -17, y: 64, z: 5 },
      max: { x: -15, y: 64, z: 6 }
    })
    const transformed = transformClipboard(transformClipboard(clip, 'rotate'), 'mirrorX')
    const [placed] = placementEdits(transformed, { x: 32, y: 70, z: -16 }, false)
    expect(placed).toMatchObject({
      x: 32,
      y: 70,
      z: -16,
      voxelData: {
        positionData: [10, 0, 0],
        entities: [[10, 1, 2]],
        transform: { xx: 0, xz: 1, zx: 1, zz: 0, x: 27, y: 6, z: 1 }
      }
    })
    placed!.voxelData!.entities![0]![0] = 0
    expect(voxelData.entities[0]).toEqual([10, 1, 2])
    expect(clip.blocks[0]!.voxelData!.entities![0]).toEqual([10, 1, 2])
  })

  it('places and stacks entities anchored in air with includeAir disabled', () => {
    const cells = [{ x: 0, y: 2, z: 0, block: AIR, voxelData: { entities: [[10, 0, 0]] } }]
    const box = { min: { x: 0, y: 2, z: 0 }, max: { x: 0, y: 2, z: 0 } }
    expect(
      placementEdits(clipboardFromCells(cells, box), { x: 5, y: 6, z: 7 }, false)
    ).toHaveLength(1)
    expect(
      stackEdits(cells, box, { x: 1, y: 0, z: 0 }, 2, false).map(
        edit => edit.voxelData?.transform?.x
      )
    ).toEqual([1, 2])
  })
})
