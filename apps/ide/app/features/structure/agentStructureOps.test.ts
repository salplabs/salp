import { describe, expect, it } from 'vite-plus/test'
import type { StructureOperation } from '@salplabs/agent-host/structureContracts'
import type { StructureGrid } from '~/workbench/agent/tools/structureToolkit'
import { applyStructureOperations, parseBlockSpec } from './agentStructureOps'
import { MAX_OPERATION_CELLS } from '~/features/voxel-studio/engine/shapes'

const AIR = { name: 'minecraft:air', states: {}, version: 1 }

function grid(x: number, y: number, z: number): StructureGrid {
  return {
    size: [x, y, z],
    palette: [AIR],
    cells: new Int32Array(x * y * z),
    jigsaws: [],
    entities: []
  }
}
function at(target: StructureGrid, x: number, y: number, z: number) {
  const index = target.cells[(x * target.size[1] + y) * target.size[2] + z]!
  return index < 0 ? 'void' : target.palette[index]!.name.replace('minecraft:', '')
}
function run(
  target: StructureGrid,
  operations: StructureOperation[],
  palette: Record<string, string> = {},
  known: string[] | null = null
) {
  return applyStructureOperations({
    grid: target,
    operations,
    palette: new Map(Object.entries(palette)),
    known: known && new Set(known)
  })
}

describe('parseBlockSpec', () => {
  it('reads identifiers, typed states, palette names and void', () => {
    expect(
      parseBlockSpec(
        'oak_stairs[weirdo_direction=2,upside_down_bit=false,wood_type="oak"]',
        new Map()
      )
    ).toMatchObject({
      name: 'minecraft:oak_stairs',
      states: { weirdo_direction: 2, upside_down_bit: false, wood_type: 'oak' }
    })
    expect(parseBlockSpec('wall', new Map([['wall', 'minecraft:stone_bricks']]))).toMatchObject({
      name: 'minecraft:stone_bricks'
    })
    expect(parseBlockSpec('void', new Map())).toBeNull()
    expect(
      parseBlockSpec(
        'a',
        new Map([
          ['a', 'b'],
          ['b', 'a']
        ])
      )
    ).toMatch(/refers to itself/)
    expect(parseBlockSpec('stone[facing]', new Map())).toMatch(/key=value/)
  })
})

describe('applyStructureOperations', () => {
  it('leaves the entire grid unchanged on later failures and filters copies by partial states', () => {
    const target = grid(4, 1, 1)
    const original = structuredClone(target)
    expect(
      run(target, [
        { op: 'set', at: [[0, 0, 0]], block: 'stone' },
        { op: 'set', at: [[4, 0, 0]], block: 'dirt' }
      ])
    ).toMatch(/outside/)
    expect(target).toEqual(original)
    expect(
      run(target, [
        { op: 'set', at: [[0, 0, 0]], block: 'stone' },
        { op: 'set', at: [[1, 0, 0]], block: 'dirt' },
        { op: 'copy', from: [0, 0, 0], to: [1, 0, 0], at: [2, 0, 0], match: 'stone' }
      ])
    ).toMatchObject({ changed: 3 })
    expect(at(target, 2, 0, 0)).toBe('stone')
    expect(at(target, 3, 0, 0)).toBe('air')
    const before = structuredClone(target)
    expect(
      run(target, [
        { op: 'set', at: [[0, 0, 0]], block: 'rail[rail_direction=2]' },
        { op: 'copy', from: [0, 0, 0], to: [0, 0, 0], at: [3, 0, 0], transform: 'rotate90' }
      ])
    ).toMatch(/Cannot safely transform/)
    expect(target).toEqual(before)
  })
  it('fills a hollow room and emits only changed cells', () => {
    const target = grid(3, 3, 3)
    const outcome = run(
      target,
      [{ op: 'fill', from: [0, 0, 0], to: [2, 2, 2], block: 'planks', mode: 'hollow' }],
      { planks: 'minecraft:oak_planks' }
    )
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(at(target, 1, 1, 1)).toBe('air')
    expect(at(target, 0, 1, 1)).toBe('oak_planks')
    // The air interior already was air, so it is not an edit.
    expect(outcome.changed).toBe(26)
    expect(
      outcome.edits.every(
        edit => edit.block?.name === 'minecraft:oak_planks' && edit.paletteIndex === -1
      )
    ).toBe(true)
  })

  it('draws layers row by row along Z and leaves unmapped characters alone', () => {
    const target = grid(3, 1, 2)
    run(target, [{ op: 'fill', from: [0, 0, 0], to: [2, 0, 1], block: 'dirt' }])
    run(target, [{ op: 'layer', y: 0, rows: ['s s', ' v'], key: { s: 'stone', v: 'void' } }])
    expect([at(target, 0, 0, 0), at(target, 1, 0, 0), at(target, 2, 0, 0)]).toEqual([
      'stone',
      'dirt',
      'stone'
    ])
    expect(at(target, 1, 0, 1)).toBe('void')
  })

  it('copies with rotation and rotates block states with the blocks', () => {
    const target = grid(4, 1, 4)
    run(target, [
      { op: 'set', at: [[0, 0, 0]], block: 'oak_stairs[weirdo_direction=0]' },
      { op: 'set', at: [[1, 0, 0]], block: 'stone' },
      { op: 'copy', from: [0, 0, 0], to: [1, 0, 0], at: [2, 0, 2], transform: 'rotate90' }
    ])
    // A 2×1 row turned clockwise becomes a 1×2 column; east-facing stairs face south.
    expect(at(target, 2, 0, 2)).toBe('oak_stairs')
    expect(at(target, 2, 0, 3)).toBe('stone')
    const stairs = target.palette[target.cells[(2 * 1 + 0) * 4 + 2]!]!
    expect(stairs.states.weirdo_direction).toBe(2)
  })

  it('stacks copies and replaces by partial state match', () => {
    const target = grid(5, 1, 1)
    run(target, [
      { op: 'set', at: [[0, 0, 0]], block: 'log[pillar_axis=y]' },
      { op: 'stack', from: [0, 0, 0], to: [0, 0, 0], offset: [2, 0, 0], count: 2 },
      { op: 'replace', match: 'log', block: 'stone' }
    ])
    expect([0, 1, 2, 3, 4].map(x => at(target, x, 0, 0))).toEqual([
      'stone',
      'air',
      'stone',
      'air',
      'stone'
    ])
  })

  it('places jigsaw connectors with their patch and orientation', () => {
    const outcome = run(grid(2, 2, 2), [
      {
        op: 'jigsaw',
        at: [1, 0, 0],
        facing: 'north',
        name: 'salp:door',
        pool: 'salp:rooms',
        target: 'salp:door'
      }
    ])
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(outcome.edits).toEqual([
      expect.objectContaining({
        x: 1,
        y: 0,
        z: 0,
        block: expect.objectContaining({
          name: 'minecraft:jigsaw',
          states: { facing_direction: 2, rotation: 0 }
        }),
        jigsaw: expect.objectContaining({
          facing: 'north',
          name: 'salp:door',
          targetPool: 'salp:rooms',
          target: 'salp:door'
        })
      })
    ])
  })

  it('drops a connector patch when a later operation overwrites its cell', () => {
    const outcome = run(grid(1, 1, 1), [
      { op: 'jigsaw', at: [0, 0, 0], facing: 'up' },
      { op: 'set', at: [[0, 0, 0]], block: 'stone' }
    ])
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(outcome.edits[0]).not.toHaveProperty('jigsaw')
  })

  it('merges successive connector patches and respects later block orientation', () => {
    const outcome = run(grid(1, 1, 1), [
      { op: 'jigsaw', at: [0, 0, 0], facing: 'up', name: 'salp:door' },
      { op: 'jigsaw', at: [0, 0, 0], facing: 'north', target: 'salp:room' },
      { op: 'set', at: [[0, 0, 0]], block: 'jigsaw[facing_direction=5,rotation=0]' }
    ])
    expect(outcome).toMatchObject({
      edits: [
        {
          block: { states: { facing_direction: 5 } },
          jigsaw: { name: 'salp:door', target: 'salp:room', facing: undefined, rotation: undefined }
        }
      ]
    })
  })

  it('enforces the cell budget for replace, layer and repeated stack destinations', () => {
    expect(
      run(grid(MAX_OPERATION_CELLS + 1, 1, 1), [{ op: 'replace', match: 'air', block: 'stone' }])
    ).toMatch(/Work in parts/)
    expect(
      run(grid(MAX_OPERATION_CELLS + 1, 1, 1), [
        { op: 'layer', y: 0, rows: ['s'.repeat(MAX_OPERATION_CELLS + 1)], key: { s: 'stone' } }
      ])
    ).toMatch(/Work in parts/)
    expect(
      run(grid(MAX_OPERATION_CELLS * 3, 1, 1), [
        {
          op: 'stack',
          from: [0, 0, 0],
          to: [MAX_OPERATION_CELLS - 1, 0, 0],
          offset: [MAX_OPERATION_CELLS, 0, 0],
          count: 2,
          include_air: true
        }
      ])
    ).toMatch(/Work in parts/)
  })

  it('counts distinct cells per operation, not writes across the entire batch', () => {
    const operation: StructureOperation = {
      op: 'fill',
      from: [0, 0, 0],
      to: [MAX_OPERATION_CELLS - 1, 0, 0],
      block: 'stone',
      mode: 'hollow'
    }
    expect(
      run(
        grid(MAX_OPERATION_CELLS, 1, 1),
        Array.from({ length: 5 }, () => operation)
      )
    ).toMatchObject({ changed: MAX_OPERATION_CELLS })
  })

  it('stops on the first invalid operation and names it', () => {
    const target = grid(2, 2, 2)
    expect(
      run(target, [
        { op: 'set', at: [[0, 0, 0]], block: 'stone' },
        { op: 'fill', from: [0, 0, 0], to: [2, 0, 0], block: 'stone' }
      ])
    ).toMatch(/operations\[1\] \(fill\).*outside the 2×2×2 structure/)
    expect(
      run(target, [{ op: 'set', at: [[0, 0, 0]], block: 'stonebrick' }], {}, [
        'minecraft:stone',
        'minecraft:stone_bricks',
        'minecraft:mossy_stone_bricks'
      ])
    ).toMatch(/unknown block minecraft:stonebrick.*minecraft:stone_bricks/)
    expect(run(target, [{ op: 'jigsaw', at: [0, 0, 0], facing: 'east', rotation: 1 }])).toMatch(
      /rotation only applies/
    )
  })
})
