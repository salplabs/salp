import { describe, expect, it } from 'vite-plus/test'
import { applyStructureScenePatch, structureSceneFromSnapshot } from './structureScene'
import { EMPTY_STRUCTURE_VOXEL_CHANGES, type StructureSceneSnapshot } from './contracts'

const emptyMesh = () => ({
  quads: new Uint32Array(),
  groups: []
})

function region(
  x: number,
  pickBlocks: Array<{ x: number; y: number; z: number; paletteIndex: number }> = []
) {
  return {
    key: { x, y: 0, z: 0 },
    mesh: emptyMesh(),
    secondaryMesh: emptyMesh(),
    pickBlocks,
    secondaryPickBlocks: []
  }
}

function snapshot(): StructureSceneSnapshot {
  return {
    generation: 0,
    size: { x: 64, y: 32, z: 32 },
    palette: [{ name: 'minecraft:air', states: {}, version: 1 }],
    primary: { kind: 'u8', data: new Array(64 * 32 * 32).fill(1) },
    secondary: { kind: 'u8', data: new Array(64 * 32 * 32).fill(0) },
    regions: [region(0), region(1)]
  }
}

describe('structure scene patches', () => {
  it('publishes entity replacement and palette rollback without replacing voxel buffers', () => {
    const initial = structureSceneFromSnapshot({
      ...snapshot(),
      palette: [...snapshot().palette, { name: 'demo:chest', states: {}, version: 1 }]
    })
    const entity = { identifier: 'minecraft:cow', position: [1, 2, 3] as [number, number, number] }
    const next = applyStructureScenePatch(initial, {
      generation: 1,
      paletteTruncate: 1,
      entities: [entity],
      voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
      regions: []
    })
    expect(next.preview.palette).toHaveLength(1)
    expect(next.preview.entities).toEqual([entity])
    expect(next.preview.primaryBlockIndices).toBe(initial.preview.primaryBlockIndices)
    expect(next.regions.get('1,0,0')).toBe(initial.regions.get('1,0,0'))
    expect(
      applyStructureScenePatch(next, {
        generation: 1,
        entities: [],
        voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
        regions: [region(0)]
      })
    ).toBe(next)
    expect(
      applyStructureScenePatch(next, {
        generation: 2,
        entities: [],
        voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
        regions: []
      }).preview.entities
    ).toEqual([])
  })
  it('updates only supplied voxels and replacement regions', () => {
    const initial = structureSceneFromSnapshot(snapshot())
    const next = applyStructureScenePatch(initial, {
      generation: 1,
      paletteAppend: [{ name: 'minecraft:stone', states: {}, version: 1 }],
      voxels: { index: Uint32Array.of(7), primary: Int32Array.of(1), secondary: Int32Array.of(-1) },
      removedRegions: [],
      regions: [region(0, [{ x: 0, y: 0, z: 0, paletteIndex: 1 }])]
    })

    expect(next.preview.primaryBlockIndices?.[7]).toBe(1)
    expect(next.preview.primaryBlockIndices).toBe(initial.preview.primaryBlockIndices)
    expect(next.preview.palette[1]?.name).toBe('minecraft:stone')
    expect(next.preview.regions?.[0]?.pickBlocks).toHaveLength(1)
    expect(next.preview.regions?.[0]).not.toBe(initial.preview.regions?.[0])
    expect(next.preview.regions?.[1]).toBe(initial.preview.regions?.[1])
    expect(next.regions.get('1,0,0')).toBe(initial.regions.get('1,0,0'))
  })

  it('ignores stale generations', () => {
    const initial = structureSceneFromSnapshot(snapshot())
    expect(
      applyStructureScenePatch(initial, {
        generation: 0,
        voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
        regions: []
      })
    ).toBe(initial)
  })

  it('hydrates only geometry at the current generation and rejects equal-generation edits', () => {
    const initial = structureSceneFromSnapshot({ ...snapshot(), regions: [] })
    const hydrated = applyStructureScenePatch(initial, {
      generation: 0,
      voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
      regions: [region(1)]
    })
    expect(hydrated.regions.has('1,0,0')).toBe(true)
    expect(hydrated.preview.primaryBlockIndices).toBe(initial.preview.primaryBlockIndices)
    const edited = applyStructureScenePatch(hydrated, {
      generation: 1,
      voxels: {
        index: Uint32Array.of(0),
        primary: Int32Array.of(-1),
        secondary: Int32Array.of(-1)
      },
      regions: []
    })
    expect(
      applyStructureScenePatch(edited, {
        generation: 0,
        voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
        regions: [region(0)]
      })
    ).toBe(edited)
    expect(
      applyStructureScenePatch(edited, {
        generation: 1,
        voxels: {
          index: Uint32Array.of(0),
          primary: Int32Array.of(0),
          secondary: Int32Array.of(-1)
        },
        regions: [region(0)]
      })
    ).toBe(edited)
  })
})
