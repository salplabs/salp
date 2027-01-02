import { createLifetime } from '~/shared/owner'
import { createSignal } from '@solidjs/signals'
import { whenSettled } from '~/shared/settled'
import { expect, it, vi } from 'vitest'
import type { McStructurePreview, StructureRegionPreview } from '@salplabs/ide-runtime/protocol'
import type { StructureResource } from '~/features/structure/structureResource'
import type { StudioBlock } from '../engine/studioTypes'
import { createStructureStudioSource } from './structureStudioSourceModel'

function region(x: number, y = 0): StructureRegionPreview {
  const mesh = () => ({ quads: new Uint32Array(), groups: [] })
  return {
    key: { x, y, z: 0 },
    mesh: mesh(),
    secondaryMesh: mesh(),
    pickBlocks: [],
    secondaryPickBlocks: []
  }
}

function loadingFixture() {
  const scope = createLifetime()
  const state = scope.run(() => {
    const [preview, setPreview] = createSignal<McStructurePreview | null>(null)
    const [error, setError] = createSignal<string | null>(null)
    const resource = {
      value: {
        get value() {
          const current = preview()
          return current ? { preview: current } : null
        }
      },
      error: {
        get value() {
          return error()
        }
      }
    } as StructureResource
    const source = createStructureStudioSource({
      resource: () => resource,
      editable: () => true,
      layer: () => 'primary'
    })
    return { source, setPreview, setError }
  })
  return { ...state, dispose: scope.dispose }
}

it('keeps the editor loading through header and partial batches until every region arrives', async () => {
  const f = loadingFixture()
  const header: McStructurePreview = { size: { x: 64, y: 33, z: 1 }, palette: [], regions: [] }
  const sink = { set: vi.fn(), remove: vi.fn(), clear: vi.fn() }
  const detach = f.source.attach(sink)
  try {
    await whenSettled()
    expect(f.source.loading()).toBe('Loading structure…')
    expect(f.source.editable()).toBe(false)
    f.setPreview(header)
    await whenSettled()
    expect(f.source.loading()).toBe('Loading structure blocks… 0%')
    expect(f.source.editable()).toBe(false)
    const first = region(0)
    f.setPreview({ ...header, regions: [first] })
    await whenSettled()
    expect(f.source.loading()).toBe('Loading structure blocks… 25%')
    expect(f.source.editable()).toBe(false)
    expect(sink.set).toHaveBeenCalledOnce()
    f.setPreview({ ...header, regions: [first, region(1), region(0, 1), region(1, 1)] })
    await whenSettled()
    expect(f.source.loading()).toBeNull()
    expect(f.source.editable()).toBe(true)
    // Already uploaded regions retain their identity during hydration.
    expect(sink.set).toHaveBeenCalledTimes(4)
  } finally {
    detach()
    f.dispose()
  }
})

it('surfaces a terminal geometry error without leaving the editor loading or editable', async () => {
  const f = loadingFixture()
  try {
    f.setPreview({ size: { x: 64, y: 1, z: 1 }, palette: [], regions: [region(0)] })
    f.setError('Could not load structure blocks. Reload the structure to retry.')
    await whenSettled()
    expect(f.source.error()).toMatch(/Reload the structure/)
    expect(f.source.loading()).toBeNull()
    expect(f.source.editable()).toBe(false)
    // A successful reload must clear the failure and admit the complete scene.
    f.setError(null)
    f.setPreview({ size: { x: 32, y: 1, z: 1 }, palette: [], regions: [region(0)] })
    await whenSettled()
    expect(f.source.error()).toBeNull()
    expect(f.source.loading()).toBeNull()
    expect(f.source.editable()).toBe(true)
  } finally {
    f.dispose()
  }
})

it('keeps complete geometry editable after a failed reload', async () => {
  const f = loadingFixture()
  try {
    f.setPreview({ size: { x: 1, y: 1, z: 1 }, palette: [], regions: [region(0)] })
    await whenSettled()
    f.setError('invalid replacement')
    await whenSettled()
    expect(f.source.editable()).toBe(true)
  } finally {
    f.dispose()
  }
})

it('accepts a zero-volume structure without waiting for a geometry batch', async () => {
  const f = loadingFixture()
  try {
    f.setPreview({ size: { x: 0, y: 1, z: 1 }, palette: [], regions: [] })
    await whenSettled()
    expect(f.source.loading()).toBeNull()
    expect(f.source.editable()).toBe(true)
  } finally {
    f.dispose()
  }
})

it('copies heterogeneous cells in coordinate order when the resource omits voxel metadata', async () => {
  const stone: StudioBlock = { name: 'minecraft:stone', states: {}, version: 1 }
  const dirt: StudioBlock = { name: 'minecraft:dirt', states: {}, version: 1 }
  const gold: StudioBlock = { name: 'minecraft:gold_block', states: {}, version: 1 }
  const palette = [stone, dirt, gold]
  const indices = [1, 0, 2, 1, 0, 2, 1, 2]
  const readBlocks = vi.fn(async () => ({ palette, indices }))
  const resource = {
    value: {
      value: {
        preview: {
          size: { x: 2, y: 2, z: 2 },
          sceneGeneration: 0,
          palette: [stone],
          blockIndices: new Int32Array(8),
          regions: []
        }
      }
    },
    error: { value: null },
    readBlocks
  } as unknown as StructureResource
  const scope = createLifetime()
  const source = scope.run(() =>
    createStructureStudioSource({
      resource: () => resource,
      editable: () => true,
      layer: () => 'primary'
    })
  )!
  try {
    const cells = await source.readBox({ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } })
    expect(readBlocks).toHaveBeenCalledExactlyOnceWith([0, 0, 0], [1, 1, 1], 'primary')
    expect(cells.map(cell => [cell.x, cell.y, cell.z])).toEqual([
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
      [0, 1, 1],
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
      [1, 1, 1]
    ])
    expect(cells.map(cell => cell.block.name)).toEqual(indices.map(index => palette[index]!.name))
    expect(cells.every(cell => cell.voxelData === undefined)).toBe(true)
  } finally {
    scope.dispose()
  }
})

it('writes palette indices for known blocks and lists used blocks by count', async () => {
  const block = (name: string): StudioBlock => ({ name, states: {}, version: 1 })
  const palette = [block('a:air'), block('a:stone'), block('a:dirt'), block('a:stone')]
  const applyEdits = vi.fn(async () => true)
  const resource = {
    value: {
      value: {
        preview: {
          size: { x: 7, y: 1, z: 1 },
          sceneGeneration: 0,
          palette,
          blockIndices: Int32Array.from([0, 0, 2, 2, 3, -1, 1]),
          regions: []
        }
      }
    },
    error: { value: null },
    applyEdits
  } as unknown as StructureResource
  const scope = createLifetime()
  const source = scope.run(() =>
    createStructureStudioSource({
      resource: () => resource,
      editable: () => true,
      layer: () => 'primary'
    })
  )!
  try {
    expect(source.usedBlocks()).toEqual([palette[2], palette[1]])
    const gold = block('a:gold')
    const stone = block('a:stone')
    await source.apply(
      [
        { x: 0, y: 0, z: 0, block: stone },
        { x: 1, y: 0, z: 0, block: gold },
        { x: 2, y: 0, z: 0, block: gold }
      ],
      undefined,
      'Paint'
    )
    expect(applyEdits).toHaveBeenCalledExactlyOnceWith(
      [
        { x: 0, y: 0, z: 0, layer: 'primary', paletteIndex: 1 },
        { x: 1, y: 0, z: 0, layer: 'primary', paletteIndex: -1, block: gold },
        { x: 2, y: 0, z: 0, layer: 'primary', paletteIndex: -1, block: gold }
      ],
      'Paint'
    )
  } finally {
    scope.dispose()
  }
})
