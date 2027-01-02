import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemo, createSignal } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'
import { MAX_WORLD_EDITS_PER_REQUEST } from '@salplabs/protocol'
import type {
  WorldDimension,
  WorldRegionMesh,
  WorldRegionOutcome
} from '@salplabs/ide-runtime/protocol'
import type { WorldPreviewResource } from '~/features/world/worldResource'
import { AIR, type StudioBlock, type StudioEdit } from '../engine/studioTypes'
import type { RegionUpload } from '../engine/voxelRenderer'
import { clipboardFromCells, placementEdits, stackEdits } from '../engine/selectionOps'
import { createRegionUploadQueue } from '../engine/regionUploadQueue'
import { createWorldStudioSource } from './worldStudioSourceModel'

import { sectionsForCells } from './worldRegions'

const STONE: StudioBlock = { name: 'minecraft:stone', states: {}, version: 1 }
const GOLD: StudioBlock = { name: 'minecraft:gold_block', states: {}, version: 1 }
const DIAMOND: StudioBlock = { name: 'minecraft:diamond_block', states: {}, version: 1 }
const CELL = { x: 1, y: 1, z: 1 }

function fixture(renderDistance = 4, farDistance = 0) {
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
    frames.set(++nextFrame, run)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const [dimension, setDimension] = createSignal<WorldDimension>('overworld')
  const [distance, setRenderDistance] = createSignal(renderDistance)
  const [far, setFarDistance] = createSignal(farDistance)
  const readBlocks = vi.fn(async () => ({ palette: [STONE], indices: [0] }))
  const applyEdits = vi.fn(async (edits: StudioEdit[], _dimension: WorldDimension) => ({
    voxelsChanged: edits.length
  }))
  const resource = {
    error: { value: null },
    value: {
      value: {
        occupancy: { get: vi.fn((_x: number, _z: number): number | undefined => 0) },
        descriptor: {}
      }
    },
    admitLoads: vi.fn(),
    reloadSummaries: vi.fn(async () => {}),
    readBlocks,
    applyEdits,
    loadRegionOccupancy: vi.fn(async () => {}),
    loadRegions: vi.fn<WorldPreviewResource['loadRegions']>(async () => [])
  }
  let generation = 0
  resource.admitLoads.mockImplementation(() => ({
    owner: Symbol(),
    generation: ++generation
  }))
  const source = createWorldStudioSource({
    resource: () => resource as unknown as WorldPreviewResource,
    dimension,
    renderDistance: distance,
    farDistance: far
  })
  async function frame() {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const run of callbacks) run(0)
    for (let index = 0; index < 8; index++) await Promise.resolve()
  }
  return {
    source,
    dimension,
    setDimension,
    setRenderDistance,
    setFarDistance,
    resource,
    readBlocks,
    applyEdits,
    frames,
    frame
  }
}

function mesh(regionX: number, regionZ: number): WorldRegionMesh {
  return {
    regionX,
    regionZ,
    palette: [],
    quads: new Uint32Array(),
    groups: [],
    pickColumns: [],
    bounds: null,
    visibility: (1 << 15) - 1
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('world region invalidation', () => {
  it('uses the edited voxel halo instead of invalidating entire border chunks', () => {
    expect(sectionsForCells([{ x: 1, y: 1, z: 1 }])).toEqual([[0, 0, 0]])
    expect(sectionsForCells([{ x: 62, y: 1, z: 62 }])).toEqual([[0, 0, 0]])
    expect(sectionsForCells([{ x: -2, y: 1, z: -2 }])).toEqual([[-1, 0, -1]])
    expect(sectionsForCells([{ x: 20, y: 20, z: 20 }])).toEqual([[0, 0, 0]])
    expect(sectionsForCells([{ x: 20, y: 31, z: 20 }])).toEqual([
      [0, 0, 0],
      [0, 1, 0]
    ])
    expect(sectionsForCells([{ x: 0, y: 0, z: 0 }])).toHaveLength(8)
  })
})

describe('batched world streaming', () => {
  it('coalesces nearest regions into bounded requests with bounded concurrency', async () => {
    const { source, resource, frame } = fixture(12)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const pending = Promise.withResolvers<WorldRegionOutcome[]>()
    resource.loadRegions.mockImplementation(() => pending.promise)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    // Small batches, more of them in flight: the nearest regions return first.
    expect(resource.loadRegions).toHaveBeenCalledTimes(4)
    expect(resource.loadRegions.mock.calls.map(([regions]) => regions.length)).toEqual([4, 4, 4, 4])
    const regions = resource.loadRegions.mock.calls.flatMap(([regions]) => regions)
    expect(regions[0]).toEqual([0, 0])
    expect(new Set(regions.map(region => region.join(','))).size).toBe(16)
    expect(source.stats().loading).toBe(16)
    source.dispose?.()
    pending.resolve([])
  })

  it('updates source revisions once for a batch of region outcomes', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    resource.loadRegions.mockImplementation(async regions =>
      regions.map(([x, z]) => ({ regionX: x, regionZ: z, mesh: mesh(x, z) }))
    )
    const sink = { set: vi.fn(), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    const previous = source.revision()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    const batches = resource.loadRegions.mock.calls.length
    expect(batches).toBeGreaterThan(0)
    expect(sink.set.mock.calls.length).toBeGreaterThan(batches)
    // One revision per response, not per region.
    expect(source.revision()).toBe(previous + batches)
    expect(source.stats().loading).toBe(0)
    source.dispose?.()
  })

  it('counts nearby blocks as sections arrive and leave', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    resource.loadRegions.mockImplementation(async regions =>
      regions.map(([x, z]) => {
        const region = mesh(x, z)
        if (x === 0 && z === 0) {
          region.palette = [AIR, STONE, GOLD]
          region.pickColumns = [
            {
              x: 0,
              z: 0,
              yBase: 0,
              layerCount: 1,
              packedPicks: Uint32Array.of(0, 2, 1, 1, 2, 1, 3, 0, 4, 1)
            }
          ]
        }
        return { regionX: x, regionZ: z, mesh: region }
      })
    )
    source.attach({ set: vi.fn(), remove: vi.fn(), clear: vi.fn() })
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    // Most common first; air never counts.
    expect(source.usedBlocks?.()).toEqual([STONE, GOLD])
    source.update?.({ x: 4096, y: 64, z: 4096 })
    await frame()
    expect(source.usedBlocks?.()).toEqual([])
    source.dispose?.()
  })

  it('ignores responses for regions that left the camera view', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const pending = Promise.withResolvers<WorldRegionOutcome[]>()
    resource.loadRegions.mockImplementation(() => pending.promise)
    const sink = { set: vi.fn(), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    source.update?.({ x: 4096, y: 64, z: 4096 })
    pending.resolve([{ regionX: 0, regionZ: 0, mesh: mesh(0, 0) }])
    for (let index = 0; index < 8; index++) await Promise.resolve()
    expect(sink.set).not.toHaveBeenCalled()
    expect(source.stats().regions).toBe(0)
    source.dispose?.()
  })

  it('cancels the queued frame and invalidates in-flight reads on disposal', async () => {
    const { source, frames, frame, resource } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const occupancy = Promise.withResolvers<undefined>()
    resource.loadRegionOccupancy.mockImplementationOnce(() => occupancy.promise)
    await settledTick()
    source.update?.(CELL)
    source.update?.({ ...CELL, x: 32 })
    expect(frames.size).toBe(1)
    await frame()
    expect(resource.loadRegionOccupancy).toHaveBeenCalledOnce()
    source.update?.({ ...CELL, x: 64 })
    source.dispose?.()
    expect(frames.size).toBe(0)
    occupancy.resolve(undefined)
    await frame()
    expect(resource.loadRegions).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
    expect(resource.loadRegionOccupancy).toHaveBeenCalledOnce()
  })

  it('runs one more pass when an occupancy read fails after a camera update', async () => {
    const { source, resource, frame, frames } = fixture()
    const occupancy = Promise.withResolvers<undefined>()
    resource.loadRegionOccupancy.mockImplementationOnce(() => occupancy.promise)
    await settledTick()
    source.update?.(CELL)
    await frame()
    source.update?.({ ...CELL, x: 64 })
    await frame()
    source.update?.({ ...CELL, x: 128 })
    await frame()
    expect(resource.loadRegionOccupancy).toHaveBeenCalledOnce()
    occupancy.reject(new Error('interrupted'))
    await settledTick()
    expect(source.error()).toContain('interrupted')
    expect(frames.size).toBe(1)
    await frame()
    expect(resource.loadRegionOccupancy).toHaveBeenCalledTimes(2)
    expect(resource.loadRegionOccupancy).toHaveBeenLastCalledWith(2, 0, 2, 'overworld')
    source.dispose?.()
  })

  it('keeps the latest camera pass queued while an occupancy read is pending', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const occupancy = Promise.withResolvers<undefined>()
    resource.loadRegionOccupancy.mockImplementationOnce(() => occupancy.promise)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    source.update?.({ x: 4096, y: 64, z: 4096 })
    await frame()
    expect(resource.loadRegions).not.toHaveBeenCalled()
    occupancy.resolve(undefined)
    for (let index = 0; index < 8; index++) await Promise.resolve()
    await frame()
    expect(resource.loadRegionOccupancy).toHaveBeenLastCalledWith(64, 64, 2, 'overworld')
    expect(resource.loadRegions.mock.calls[0]?.[0][0]).toEqual([64, 64])
    source.dispose?.()
  })

  it('cancels queued uploads immediately when their region leaves the camera retention area', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    resource.loadRegions.mockResolvedValueOnce([{ regionX: 0, regionZ: 0, mesh: mesh(0, 0) }])
    const sink = { set: vi.fn(), remove: vi.fn(), clear: vi.fn() }
    const queue = createRegionUploadQueue(sink)
    source.attach(queue)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    expect(queue.stats().queued).toBe(1)
    const occupancy = Promise.withResolvers<undefined>()
    resource.loadRegionOccupancy.mockImplementationOnce(() => occupancy.promise)
    source.update?.({ x: 4096, y: 64, z: 4096 })
    expect(queue.stats().queued).toBe(0)
    await frame()
    expect(sink.set).not.toHaveBeenCalled()
    source.dispose?.()
    queue.dispose()
    occupancy.resolve(undefined)
  })

  it('does not let obsolete batch completions clear new-generation loads', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const old = Promise.withResolvers<WorldRegionOutcome[]>()
    const current = Promise.withResolvers<WorldRegionOutcome[]>()
    resource.loadRegions
      .mockImplementationOnce(() => old.promise)
      .mockImplementation(() => current.promise)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    await source.reset()
    await frame()
    const expectedLoading = source.stats().loading
    expect(expectedLoading).toBeGreaterThan(0)
    old.resolve([{ regionX: 0, regionZ: 0, mesh: mesh(0, 0) }])
    for (let index = 0; index < 8; index++) await Promise.resolve()
    expect(source.stats().loading).toBe(expectedLoading)
    expect(source.stats().regions).toBe(0)
    source.dispose?.()
    current.resolve([])
  })

  it('updates only edited vertical sections while preserving neighboring meshes and picks', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const section = (sectionY: number, block: StudioBlock): WorldRegionMesh => ({
      ...mesh(0, 0),
      sectionY,
      palette: [block],
      pickColumns: [
        { x: 0, z: 0, yBase: sectionY * 32, layerCount: 2, packedPicks: new Uint32Array([273, 0]) }
      ]
    })
    resource.loadRegions.mockResolvedValueOnce([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: section(0, STONE) },
      { regionX: 0, regionZ: 0, sectionY: 1, mesh: section(1, GOLD) }
    ])
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    expect(source.blockAt(CELL)).toEqual(STONE)
    expect(source.blockAt({ ...CELL, y: 33 })).toEqual(GOLD)
    expect(sink.set.mock.calls.map(([upload]) => upload.key)).toEqual(['0,0,0', '0,0,1'])
    expect(sink.set.mock.calls.map(([upload]) => upload.origin.y)).toEqual([0, 0])
    // Streamed sections fade in.
    expect(sink.set.mock.calls.map(([upload]) => upload.fade)).toEqual([true, true])
    sink.set.mockClear()
    resource.loadRegions.mockResolvedValueOnce([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: section(0, GOLD) }
    ])
    await source.apply([{ ...CELL, block: GOLD }])
    expect(resource.loadRegions).toHaveBeenLastCalledWith(
      [],
      'overworld',
      resource.admitLoads.mock.results[0]!.value,
      { partitioned: true, sections: [[0, 0, 0]] }
    )
    expect(sink.set.mock.calls.map(([upload]) => upload.key)).toEqual(['0,0,0'])
    // Edits replace sections at once.
    expect(sink.set.mock.calls.map(([upload]) => upload.fade)).toEqual([false])
    expect(source.blockAt(CELL)).toEqual(GOLD)
    expect(source.blockAt({ ...CELL, y: 33 })).toEqual(GOLD)
    sink.set.mockClear()
    resource.loadRegions.mockResolvedValueOnce([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: { ...mesh(0, 0), sectionY: 0 } }
    ])
    await source.apply([{ ...CELL, block: null }])
    expect(source.blockAt(CELL)).toBeNull()
    expect(source.blockAt({ ...CELL, y: 33 })).toEqual(GOLD)
    expect(sink.set.mock.calls.map(([upload]) => upload.key)).toEqual(['0,0,0'])
    source.dispose?.()
  })

  it('does not overwrite edited sections with an earlier streaming response', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const pending = Promise.withResolvers<WorldRegionOutcome[]>()
    resource.loadRegions.mockImplementationOnce(() => pending.promise)
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    const current = { ...mesh(0, 0), sectionY: 0, palette: [GOLD] }
    resource.loadRegions.mockResolvedValueOnce([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: current }
    ])
    await source.apply([{ ...CELL, block: GOLD }])
    expect(sink.set).toHaveBeenCalledTimes(1)
    const stale = { ...mesh(0, 0), sectionY: 0, palette: [STONE] }
    const upper = { ...mesh(0, 0), sectionY: 1, palette: [STONE] }
    pending.resolve([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: stale },
      { regionX: 0, regionZ: 0, sectionY: 1, mesh: upper }
    ])
    for (let index = 0; index < 8; index++) await Promise.resolve()
    expect(sink.set.mock.calls.map(([upload]) => upload.mesh)).toEqual([current, upper])
    source.dispose?.()
  })

  it('keeps new sections when a delayed stream reports an empty region', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockImplementation((x, z) => (x === 0 && z === 0 ? 1 : 0))
    const pending = Promise.withResolvers<WorldRegionOutcome[]>()
    resource.loadRegions.mockImplementationOnce(() => pending.promise)
    await settledTick()
    source.update?.(CELL)
    await frame()
    const edited = { ...mesh(0, 0), sectionY: 0, palette: [GOLD] }
    resource.loadRegions.mockResolvedValueOnce([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: edited }
    ])
    await source.apply([{ ...CELL, block: GOLD }])
    pending.resolve([{ regionX: 0, regionZ: 0 }])
    await frame()
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    expect(sink.set.mock.calls.map(([upload]) => upload.mesh)).toEqual([edited])
    source.dispose?.()
  })

  it('streams the whole region after a section retry outside the view', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const full = [0, 1].map(sectionY => ({
      regionX: 0,
      regionZ: 0,
      sectionY,
      mesh: { ...mesh(0, 0), sectionY }
    }))
    resource.loadRegions.mockResolvedValueOnce(full)
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    resource.loadRegions.mockRejectedValueOnce(new Error('refresh failed'))
    await source.apply([{ ...CELL, block: GOLD }])
    source.update?.({ x: 4096, y: 64, z: 4096 })
    await frame()
    expect(source.stats().regions).toBe(0)
    resource.loadRegions.mockImplementationOnce(async (_regions, _dim, _epoch, options) =>
      options?.sections?.some(([x, , z]) => x === 0 && z === 0) ? [full[0]!] : []
    )
    await source.apply([{ x: 4097, y: 1, z: 4097, block: GOLD }])
    sink.set.mockClear()
    resource.loadRegions.mockImplementation(async regions =>
      regions.some(([x, z]) => x === 0 && z === 0) ? full : []
    )
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    expect(sink.set.mock.calls.map(([upload]) => upload.key)).toContain('0,0,1')
    source.dispose?.()
  })

  it('invalidates dormant neighbors touched by an edit halo before returning to them', async () => {
    const { source, resource, frame } = fixture()
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    resource.loadRegions.mockResolvedValueOnce([
      { regionX: 0, regionZ: 0, sectionY: 0, mesh: { ...mesh(0, 0), sectionY: 0 } },
      { regionX: 1, regionZ: 0, sectionY: 0, mesh: { ...mesh(1, 0), sectionY: 0 } }
    ])
    const sink = { set: vi.fn(), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    source.update?.({ x: 4096, y: 64, z: 4096 })
    await frame()
    expect(source.stats().regions).toBe(0)
    await source.apply([{ x: 63, y: 20, z: 20, block: GOLD }])
    expect(resource.loadRegions).toHaveBeenLastCalledWith(
      [],
      'overworld',
      resource.admitLoads.mock.results[0]!.value,
      {
        partitioned: true,
        sections: [
          [0, 0, 0],
          [1, 0, 0]
        ]
      }
    )
    sink.set.mockClear()
    const before = resource.loadRegions.mock.calls.length
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()
    expect(sink.set).not.toHaveBeenCalled()
    expect(resource.loadRegions.mock.calls.slice(before).flatMap(([regions]) => regions)).toEqual(
      expect.arrayContaining([
        [0, 0],
        [1, 0]
      ])
    )
    source.dispose?.()
  })
})

describe('coarse distant terrain', () => {
  /** Answer full requests with one section per region and coarse ones with their level. */
  function answer(resource: ReturnType<typeof fixture>['resource']) {
    resource.loadRegions.mockImplementation(async (regions, _dimension, _epoch, options) =>
      regions.map(([x, z]) =>
        options?.lod
          ? { regionX: x, regionZ: z, lod: options.lod, mesh: { ...mesh(x, z), lod: options.lod } }
          : { regionX: x, regionZ: z, sectionY: 0, mesh: { ...mesh(x, z), sectionY: 0 } }
      )
    )
  }

  async function settle(frame: () => Promise<void>, frames = 12) {
    for (let index = 0; index < frames; index++) await frame()
  }

  it.each(['mesh', 'missing', 'rejection'])(
    'retries a coarse request after an edit invalidates its delayed %s',
    async result => {
      const { source, resource, frame } = fixture(1, 16)
      resource.value.value.occupancy.get.mockImplementation((x, z) =>
        x === 3 && z === 0 ? 0xffff : 0
      )
      answer(resource)
      const respond = resource.loadRegions.getMockImplementation()!
      const held = Promise.withResolvers<void>()
      let requests = 0
      resource.loadRegions.mockImplementation(async (...args) => {
        const lod = args[3]?.lod
        if (!lod || ++requests !== 1) return respond(...args)
        await held.promise
        if (result === 'rejection') throw new Error('obsolete')
        if (result === 'missing') return [{ regionX: 3, regionZ: 0, lod, error: 'obsolete' }]
        return respond(...args)
      })
      const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
      source.attach(sink)
      await settledTick()
      source.update?.({ x: 32, y: 64, z: 32 })
      await settle(frame)
      expect(requests).toBe(1)
      await source.apply([{ ...CELL, x: 3 * 64 + 1, block: GOLD }])
      held.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(sink.set).not.toHaveBeenCalled()
      await settle(frame)
      await settledTick()
      expect(requests).toBe(2)
      expect(source.error()).toBeNull()
      expect(sink.set).toHaveBeenCalledTimes(1)
      source.dispose?.()
    }
  )

  it('rebuilds invalidated distant terrain while the camera stands still', async () => {
    const { source, resource, frame } = fixture(1, 16)
    resource.value.value.occupancy.get.mockImplementation((x, z) =>
      x === 3 && z === 0 ? 0xffff : 0
    )
    answer(resource)
    await settledTick()
    source.update?.({ x: 32, y: 64, z: 32 })
    await settle(frame)
    await settledTick()
    expect(source.stats().coarse).toBe(1)
    await source.apply([{ ...CELL, x: 3 * 64 + 1, block: GOLD }])
    await settle(frame)
    await settledTick()
    expect(source.stats().coarse).toBe(1)
    source.dispose?.()
  })

  it('loads full detail first, then coarse rings beyond it', async () => {
    const { source, resource, frame } = fixture(1, 16)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    answer(resource)
    // Distant terrain takes one request slot at a time.
    const respond = resource.loadRegions.getMockImplementation()!
    let coarseInFlight = 0
    let maxCoarseInFlight = 0
    resource.loadRegions.mockImplementation(async (...args) => {
      if (!args[3]?.lod) return respond(...args)
      maxCoarseInFlight = Math.max(maxCoarseInFlight, ++coarseInFlight)
      await Promise.resolve()
      coarseInFlight--
      return respond(...args)
    })
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 32, y: 64, z: 32 })
    await settle(frame)
    const calls = resource.loadRegions.mock.calls
    const firstCoarse = calls.findIndex(([, , , options]) => options?.lod)
    expect(firstCoarse).toBeGreaterThan(0)
    expect(calls.slice(firstCoarse).every(([, , , options]) => options?.lod)).toBe(true)
    // One level per request, at most four regions each, one request at a time.
    for (const [regions, , , options] of calls.slice(firstCoarse)) {
      expect(regions.length).toBeLessThanOrEqual(4)
      expect(options?.lod).toBeGreaterThanOrEqual(1)
    }
    expect(maxCoarseInFlight).toBe(1)
    // Region lists come in pages snapped to a four-region grid.
    const [pageX, pageZ, pageRadius] = resource.loadRegionOccupancy.mock.lastCall as unknown as [
      number,
      number,
      number
    ]
    expect(pageX % 4).toBe(0)
    expect(pageZ % 4).toBe(0)
    expect(pageRadius).toBe(Math.ceil((16 + 2) / 4) + 2)
    const coarseKeys = sink.set.mock.calls
      .map(([upload]) => upload.key)
      .filter(key => key.endsWith(',lod'))
    expect(coarseKeys.length).toBe(source.stats().coarse)
    expect(source.stats().coarse).toBeGreaterThan(0)
    // Coarse regions carry no section, so they never take part in occlusion culling.
    const coarseUpload = sink.set.mock.calls.find(([upload]) => upload.key.endsWith(',lod'))!
    expect(coarseUpload[0].section).toBeUndefined()
    expect(coarseUpload[0].far).toBe(true)
    const fullUpload = sink.set.mock.calls.find(([upload]) => !upload.key.endsWith(',lod'))!
    expect(fullUpload[0].section).toMatchObject({ y: 0, visibility: (1 << 15) - 1 })
    // The full-detail regions are not also drawn coarse.
    expect(coarseKeys).not.toContain('0,0,lod')
    source.dispose?.()
  })

  it('swaps levels without leaving holes', async () => {
    const { source, resource, frame } = fixture(1, 16)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    answer(resource)
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 32, y: 64, z: 32 })
    await settle(frame)
    expect(source.stats().regions).toBeGreaterThan(0)
    // Hold coarse responses: the old full-detail sections stay until they arrive.
    const held = Promise.withResolvers<void>()
    const respond = resource.loadRegions.getMockImplementation()!
    resource.loadRegions.mockImplementation(async (...args) => {
      if (args[3]?.lod) await held.promise
      return respond(...args)
    })
    sink.remove.mockClear()
    source.update?.({ x: 32 + 64 * 3, y: 64, z: 32 })
    await settle(frame)
    expect(sink.remove).not.toHaveBeenCalledWith('0,0,0', expect.anything())
    held.resolve()
    await settle(frame)
    // Streaming swaps cross-fade: old full detail and coarse placeholders
    // fade out while their replacements fade in.
    expect(sink.remove).toHaveBeenCalledWith('0,0,0', { fade: true })
    expect(sink.remove).toHaveBeenCalledWith('3,0,lod', { fade: true })
    expect(sink.set).toHaveBeenCalledWith(expect.objectContaining({ key: '3,0,lod', fade: true }))
    source.dispose?.()
  })

  it('does not request a failed coarse level again until its level changes', async () => {
    const { source, resource, frame } = fixture(1, 16)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    answer(resource)
    const respond = resource.loadRegions.getMockImplementation()!
    resource.loadRegions.mockImplementation(async (...args) => {
      const options = args[3]
      if (!options?.lod) return respond(...args)
      return args[0].map(([x, z]) =>
        x === 3 && z === 0
          ? { regionX: x, regionZ: z, lod: options.lod, error: 'decode failed' }
          : { regionX: x, regionZ: z, lod: options.lod, mesh: { ...mesh(x, z), lod: options.lod } }
      )
    })
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 32, y: 64, z: 32 })
    await settle(frame, 40)
    const failedRequests = () =>
      resource.loadRegions.mock.calls.filter(
        ([regions, , , options]) => options?.lod && regions.some(([x, z]) => x === 3 && z === 0)
      ).length
    expect(failedRequests()).toBe(1)
    expect(source.error()).toBe('decode failed')
    await settle(frame, 20)
    expect(failedRequests()).toBe(1)
    source.dispose?.()
  })

  it('keeps the coarse placeholder when full detail fails', async () => {
    const { source, resource, frame } = fixture(1, 16)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    answer(resource)
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    source.update?.({ x: 32, y: 64, z: 32 })
    await settle(frame)
    expect(sink.set).toHaveBeenCalledWith(expect.objectContaining({ key: '3,0,lod' }))
    const respond = resource.loadRegions.getMockImplementation()!
    resource.loadRegions.mockImplementation(async (...args) =>
      args[3]?.lod
        ? respond(...args)
        : args[0].map(([x, z]) => ({ regionX: x, regionZ: z, error: 'read failed' }))
    )
    sink.remove.mockClear()
    // Move so region 3,0 enters full detail.
    source.update?.({ x: 32 + 64 * 3, y: 64, z: 32 })
    await settle(frame)
    expect(sink.remove).not.toHaveBeenCalledWith('3,0,lod', expect.anything())
    source.dispose?.()
  })

  it('turns coarse terrain off at or below the render distance', async () => {
    const { source, resource, frame } = fixture(4, 4)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    answer(resource)
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await settle(frame)
    expect(resource.loadRegions.mock.calls.some(([, , , options]) => options?.lod)).toBe(false)
    expect(source.stats().coarse).toBe(0)
    source.dispose?.()
  })

  it('caps lingering departed full-detail regions during continuous flight', async () => {
    const { source, resource, frame } = fixture(1, 32)
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const held = Promise.withResolvers<void>()
    answer(resource)
    const respond = resource.loadRegions.getMockImplementation()!
    resource.loadRegions.mockImplementation(async (...args) => {
      if (args[3]?.lod) await held.promise
      return respond(...args)
    })
    const sink = { set: vi.fn((_upload: RegionUpload) => {}), remove: vi.fn(), clear: vi.fn() }
    source.attach(sink)
    await settledTick()
    // Fly across 14 regions while coarse responses never arrive: departed
    // full-detail regions must stay bounded instead of accumulating across the
    // entire 32-chunk far radius.
    for (let step = 0; step < 14; step++) {
      source.update?.({ x: 32 + step * 64, y: 64, z: 32 })
      await settle(frame, 4)
    }
    // Current 1-chunk neighborhood (up to 4 regions) + at most 8 lingering.
    expect(source.stats().regions).toBeLessThanOrEqual(12)
    expect(sink.remove).toHaveBeenCalled()
    held.resolve()
    source.dispose?.()
  })
})

describe('world edit history', () => {
  it('allows previews only in loaded or confirmed empty columns', async () => {
    const { source, resource } = fixture()
    await settledTick()
    const mask = resource.value.value.occupancy.get
    mask.mockReturnValue(undefined)
    expect(source.canEdit(CELL)).toBe(false)
    mask.mockReturnValue(1)
    expect(source.canEdit(CELL)).toBe(false)
    mask.mockReturnValue(0)
    expect(source.canEdit(CELL)).toBe(true)
    source.dispose?.()
  })

  it('checks air against the full read before staging a placement and its undo', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    const empty = { ...CELL, x: 2 }
    readBlocks.mockResolvedValue({ palette: [STONE, AIR], indices: [0, 1] })
    expect(source.blockAt(CELL)).toBeNull()
    expect(
      await source.apply(
        [
          { ...CELL, block: GOLD },
          { ...empty, block: GOLD }
        ],
        'place'
      )
    ).toBe(1)
    expect(applyEdits).toHaveBeenCalledExactlyOnceWith([{ ...empty, block: GOLD }], 'overworld')
    await source.undo()
    expect(applyEdits).toHaveBeenLastCalledWith([{ ...empty, erase: true }], 'overworld')
    source.dispose?.()
  })

  it('updates reactive history consumers after edits, undo, redo and reset', async () => {
    const { source, readBlocks } = fixture()
    const observer = createLifetime()
    const available = observer.run(() =>
      createMemo(() => ({ undo: source.canUndo(), redo: source.canRedo() }))
    )
    await settledTick()
    expect(available()).toEqual({ undo: false, redo: false })

    await source.apply([{ ...CELL, block: GOLD }])
    expect(available()).toEqual({ undo: true, redo: false })
    readBlocks.mockResolvedValue({ palette: [GOLD], indices: [0] })
    await source.undo()
    expect(available()).toEqual({ undo: false, redo: true })
    await source.redo()
    expect(available()).toEqual({ undo: true, redo: false })
    await source.reset()
    expect(available()).toEqual({ undo: false, redo: false })
    observer.dispose()
    source.dispose?.()
  })

  it('drops replaced block-entity data, keeps nearby actors, and restores all of it on undo', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    const chest = { name: 'minecraft:chest', states: {}, version: 1 }
    const voxelData = { positionData: [10, 0, 0], entities: [[10, 1, 2]] }
    readBlocks.mockResolvedValue({
      palette: [chest],
      indices: [0],
      voxelData: { 0: voxelData }
    } as never)
    await settledTick()
    expect(await source.apply([{ ...CELL, block: STONE }])).toBe(1)
    expect(applyEdits).toHaveBeenLastCalledWith(
      [{ ...CELL, block: STONE, voxelData: { entities: [[10, 1, 2]] } }],
      'overworld'
    )
    await source.undo()
    expect(applyEdits).toHaveBeenLastCalledWith([{ ...CELL, block: chest, voxelData }], 'overworld')
    source.dispose?.()
  })

  it('offers one undo step for recovered cells before a viewport mounts', async () => {
    const { source, resource, applyEdits } = fixture()
    await settledTick()
    Object.assign(resource, {
      takeRecoveredEdits: () => [
        {
          dimension: 'overworld',
          before: { ...CELL, block: STONE, voxelData: { entities: [[10, 0, 1]] } },
          after: { ...CELL, block: GOLD, voxelData: { entities: [[10, 0, 2]] } }
        }
      ]
    })
    await source.reset()
    expect(source.canUndo()).toBe(true)
    expect(await source.undo()).toBe(true)
    expect(applyEdits).toHaveBeenLastCalledWith(
      [{ ...CELL, block: STONE, voxelData: { entities: [[10, 0, 1]] } }],
      'overworld'
    )
    source.dispose?.()
  })

  it('preserves attachment-only writes and restores the previous NBT on undo', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    const before = { positionData: [10, 0, 0], entities: [[10, 0, 1]] }
    readBlocks.mockResolvedValue({
      palette: [STONE],
      indices: [0],
      voxelData: { 0: before }
    } as never)
    await settledTick()
    const after = { positionData: [10, 0, 2], entities: [[10, 0, 3]] }
    expect(await source.apply([{ ...CELL, block: STONE, voxelData: after }])).toBe(1)
    expect(applyEdits).toHaveBeenLastCalledWith(
      [{ ...CELL, block: STONE, voxelData: after }],
      'overworld'
    )
    expect(await source.undo()).toBe(true)
    expect(applyEdits).toHaveBeenLastCalledWith(
      [{ ...CELL, block: STONE, voxelData: before }],
      'overworld'
    )
    source.dispose?.()
  })

  it('bounds large edit refreshes to 64 exact sections per request', async () => {
    const { source, resource } = fixture()
    await settledTick()
    const edits = Array.from({ length: 80 }, (_, index) => ({
      x: index * 128 + 20,
      y: 20,
      z: 20,
      block: GOLD
    }))
    expect(await source.apply(edits)).toBe(80)
    expect(resource.loadRegions).toHaveBeenCalledTimes(2)
    expect(
      resource.loadRegions.mock.calls.map(([regions, , , options]) => [
        regions.length,
        options?.sections?.length
      ])
    ).toEqual([
      [0, 64],
      [0, 16]
    ])
    source.dispose?.()
  })

  it('reads edited columns concurrently and lines undo up with the edits', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    let active = 0
    let peak = 0
    readBlocks.mockImplementation((async ([x]: [number, number, number]) => {
      peak = Math.max(peak, ++active)
      // Later columns answer first.
      await new Promise(resolve => setTimeout(resolve, 12 - x / 16))
      active--
      return { palette: [x % 32 ? STONE : DIAMOND], indices: [0] }
    }) as never)
    const edits = Array.from({ length: 12 }, (_, index) => ({
      x: index * 16,
      y: 20,
      z: 0,
      block: GOLD
    }))
    expect(await source.apply(edits)).toBe(12)
    expect(peak).toBe(8)
    expect(await source.undo()).toBe(true)
    expect(applyEdits).toHaveBeenLastCalledWith(
      edits.map(({ x, y, z }) => ({ x, y, z, block: x % 32 ? STONE : DIAMOND })),
      'overworld'
    )
    source.dispose?.()
  })

  it('erases buried terrain absent from surface picks and restores it on undo', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    expect(source.blockAt(CELL)).toBeNull()
    expect(await source.apply([{ ...CELL, block: null }])).toBe(1)
    expect(readBlocks).toHaveBeenCalledWith([1, 1, 1], [1, 1, 1], 'overworld')
    expect(applyEdits).toHaveBeenLastCalledWith([{ ...CELL, erase: true }], 'overworld')
    expect(await source.undo()).toBe(true)
    expect(applyEdits).toHaveBeenLastCalledWith([{ ...CELL, block: STONE }], 'overworld')
    source.dispose?.()
  })

  it.each([false, true])('restores structure void on undo (recovered %s)', async recovered => {
    const { source, readBlocks, applyEdits, resource } = fixture()
    await settledTick()
    const block = { ...STONE, name: 'minecraft:structure_void' }
    const after = { ...CELL, block: GOLD }
    if (recovered) {
      Object.assign(resource, {
        takeRecoveredEdits: () => [{ dimension: 'overworld', before: { ...CELL, block }, after }]
      })
      await source.reset()
    } else {
      readBlocks.mockResolvedValue({ palette: [block], indices: [0] })
      await source.apply([after])
    }
    await source.undo()
    expect(applyEdits).toHaveBeenLastCalledWith(
      [expect.objectContaining({ ...CELL, block })],
      'overworld'
    )
    source.dispose?.()
  })

  it('puts the original palette bytes back on undo before editing another block', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    const wool = {
      name: 'minecraft:wool',
      version: 0,
      states: {},
      paletteNbt: [10, 0, 0, 2, 3, 0, 118, 97, 108, 14, 0, 0]
    }
    readBlocks.mockResolvedValue({ palette: [wool], indices: [0] })
    await source.apply([{ ...CELL, block: GOLD }])
    await source.undo()
    await source.apply([{ ...CELL, x: CELL.x + 1, block: GOLD }])
    expect(applyEdits.mock.calls[1]![0]).toEqual([{ ...CELL, block: wool }])
    source.dispose?.()
  })

  it('skips tagged secondary air over a chest on paste and stack, but keeps it for undo', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    const chest = { ...STONE, name: 'minecraft:chest' }
    const tagged = { ...AIR, paletteNbt: [10, 0, 0, 1, 1, 0, 88, 1, 0] }
    const empty = { palette: [AIR, tagged], indices: [0], secondaryIndices: [1] }
    const target = { ...CELL, x: CELL.x + 1 }
    const box = { min: CELL, max: CELL }
    readBlocks.mockResolvedValueOnce(empty).mockResolvedValue({ palette: [chest], indices: [0] })
    const cells = await source.readBox(box)
    const clip = clipboardFromCells(cells, box)
    await source.apply(placementEdits(clip, target, false))
    await source.apply(stackEdits(cells, box, { x: 1, y: 0, z: 0 }, 1, false))
    expect(applyEdits).not.toHaveBeenCalled()
    expect(placementEdits(clip, target, true)).toHaveLength(1)
    readBlocks.mockResolvedValueOnce(empty)
    await source.apply([{ ...CELL, block: GOLD }])
    await source.undo()
    expect(applyEdits.mock.calls[1]![0]).toMatchObject([
      { ...CELL, voxelData: { secondaryBlock: tagged } }
    ])
    source.dispose?.()
  })

  it('moves a waterlogged fence across columns and puts both layers back on undo', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    const fence = { name: 'minecraft:oak_fence', states: {}, version: 1 }
    const water = { name: 'minecraft:water', states: { liquid_depth: 0 }, version: 1 }
    const origin = { ...CELL, x: 15 }
    const target = { ...CELL, x: 16 }
    const box = { min: origin, max: origin }
    const wet = { palette: [AIR, fence, water], indices: [1], secondaryIndices: [2] }
    readBlocks
      .mockResolvedValueOnce(wet)
      .mockResolvedValueOnce(wet)
      .mockResolvedValueOnce({ palette: [AIR], indices: [0] })
    const clip = clipboardFromCells(await source.readBox(box), box)
    await source.apply(
      [{ ...origin, block: null, voxelData: {} }, ...placementEdits(clip, target, false)],
      'move'
    )
    expect(applyEdits.mock.calls[0]![0]).toMatchObject([
      { ...origin, erase: true, voxelData: {} },
      { ...target, block: fence, voxelData: { secondaryBlock: water } }
    ])
    await source.undo()
    expect(applyEdits.mock.calls[1]![0]).toMatchObject([
      { ...origin, block: fence, voxelData: { secondaryBlock: water } },
      { ...target, erase: true, voxelData: {} }
    ])
    source.dispose?.()
  })

  it('filters unchanged buried blocks using authoritative reads', async () => {
    const { source, applyEdits } = fixture()
    await settledTick()
    expect(await source.apply([{ ...CELL, block: STONE }])).toBe(0)
    expect(applyEdits).not.toHaveBeenCalled()
    expect(source.canUndo()).toBe(false)
    source.dispose?.()
  })

  it('cancels an edit if its dimension changes during the inverse read', async () => {
    const { source, setDimension, readBlocks, applyEdits } = fixture()
    await settledTick()
    const read = Promise.withResolvers<{ palette: StudioBlock[]; indices: number[] }>()
    readBlocks.mockImplementationOnce(() => read.promise)
    const operation = source.apply([{ ...CELL, block: GOLD }])
    setDimension('nether')
    await settledTick()
    read.resolve({ palette: [STONE], indices: [0] })
    expect(await operation).toBe(0)
    expect(applyEdits).not.toHaveBeenCalled()
    expect(source.canUndo()).toBe(false)
    source.dispose?.()
  })

  it('keeps accepted edits undoable when the region refresh rejects', async () => {
    const { source, resource, applyEdits } = fixture()
    await settledTick()
    resource.loadRegions.mockRejectedValueOnce(new Error('refresh failed'))
    await expect(source.apply([{ ...CELL, block: GOLD }])).resolves.toBe(1)
    await settledTick()
    expect(source.error()).toBe('refresh failed')
    expect(source.canUndo()).toBe(true)
    expect(await source.undo()).toBe(true)
    expect(applyEdits).toHaveBeenLastCalledWith([{ ...CELL, block: STONE }], 'overworld')
    await settledTick()
    expect(source.error()).toBeNull()
    source.dispose?.()
  })

  it('retries failed sections when editing a different region', async () => {
    const { source, resource } = fixture()
    await settledTick()
    resource.loadRegions.mockRejectedValueOnce(new Error('refresh failed'))
    await source.apply([{ ...CELL, block: GOLD }])
    await source.apply([{ ...CELL, x: 129, block: GOLD }])
    const requested = resource.loadRegions.mock.calls.at(-1)![3]?.sections
    expect(requested).toContainEqual([0, 0, 0])
    expect(requested).toContainEqual([2, 0, 0])
    await settledTick()
    expect(source.error()).toBeNull()
    source.dispose?.()
  })

  function twoBatches() {
    return Array.from({ length: MAX_WORLD_EDITS_PER_REQUEST + 1 }, (_, i) => ({
      x: Math.floor(i / 4096),
      y: Math.floor(i / 16) % 256,
      z: i % 16,
      block: GOLD
    }))
  }

  it.each(['undo', 'redo'] as const)('splits history after partial %s', async direction => {
    const { source, applyEdits } = fixture()
    await settledTick()
    await source.apply(twoBatches(), undefined, 'Delete')
    if (direction === 'redo') await source.undo()
    applyEdits
      .mockResolvedValueOnce({ voxelsChanged: MAX_WORLD_EDITS_PER_REQUEST })
      .mockRejectedValueOnce(new Error('batch failed'))
    await expect(source[direction]()).rejects.toThrow('batch failed')
    const counts = [1, MAX_WORLD_EDITS_PER_REQUEST]
    if (direction === 'redo') counts.reverse()
    expect(source.history()).toEqual({
      index: 1,
      entries: counts.map(count => ({ label: 'Delete', count }))
    })
    expect(source.canUndo()).toBe(true)
    expect(source.canRedo()).toBe(true)
    applyEdits.mockClear()
    await source[direction === 'redo' ? 'undo' : 'redo']()
    expect(applyEdits).toHaveBeenCalledOnce()
    expect(applyEdits.mock.calls[0]![0]).toHaveLength(MAX_WORLD_EDITS_PER_REQUEST)
    expect(applyEdits.mock.calls[0]![0][0]?.block).toEqual(direction === 'redo' ? STONE : GOLD)
    source.dispose?.()
  })

  it('keeps the original cells available for undo if the move rollback also fails', async () => {
    const { source, applyEdits } = fixture()
    await settledTick()
    const edits = twoBatches().map((cell, index) => ({
      ...cell,
      block: index < MAX_WORLD_EDITS_PER_REQUEST ? null : GOLD,
      voxelData: {}
    }))
    applyEdits
      .mockResolvedValueOnce({ voxelsChanged: MAX_WORLD_EDITS_PER_REQUEST })
      .mockRejectedValueOnce(new Error('placement failed'))
      .mockRejectedValueOnce(new Error('restore failed'))
    await expect(source.apply(edits, 'move')).rejects.toThrow('restore failed')
    expect(source.canUndo()).toBe(true)
    expect(await source.undo()).toBe(true)
    expect(applyEdits.mock.calls[3]![0][0]?.block).toEqual(STONE)
    source.dispose?.()
  })

  it('restores cleared chests when the placement batch of a move fails', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    const chest = { name: 'minecraft:chest', states: {}, version: 1 }
    const voxelData = { positionData: [10, 0, 0] }
    readBlocks.mockResolvedValue({
      palette: [chest],
      indices: [0],
      voxelData: { 0: voxelData }
    } as never)
    const clears = twoBatches()
      .slice(0, -1)
      .map(cell => ({ ...cell, block: null, voxelData: {} }))
    const placements = clears.map(cell => ({ ...cell, x: cell.x + 16, block: chest, voxelData }))
    applyEdits
      .mockResolvedValueOnce({ voxelsChanged: clears.length })
      .mockRejectedValueOnce(new Error('placement failed'))
    await expect(source.apply([...clears, ...placements], 'move')).rejects.toThrow(
      'placement failed'
    )
    expect(applyEdits).toHaveBeenCalledTimes(3)
    const restored = applyEdits.mock.calls[2]![0]
    expect(restored).toHaveLength(clears.length)
    expect(restored[0]).toEqual({ x: 0, y: 0, z: 0, block: chest, voxelData })
    expect(source.canUndo()).toBe(false)
    expect(source.canRedo()).toBe(false)
    source.dispose?.()
  })

  it('allocates the leash across x=63/64 once per 65 × 32 × 32 paste and redo', async () => {
    const { source, applyEdits } = fixture()
    await settledTick()
    const transform = { xx: 1, xz: 0, zx: 0, zz: 1, x: 0, y: 0, z: 0 }
    const long = (name: string, value: number) => [
      4,
      name.length,
      0,
      ...new TextEncoder().encode(name),
      value,
      0,
      0,
      0,
      0,
      0,
      0,
      0
    ]
    const actorAt = (x: number) => [
      10,
      0,
      0,
      9,
      3,
      0,
      ...new TextEncoder().encode('Pos'),
      3,
      3,
      0,
      0,
      0,
      x,
      ...new Uint8Array(11)
    ]
    const holder = [...actorAt(63), ...long('UniqueID', 1), 0]
    const leashed = [...actorAt(64), ...long('UniqueID', 2), ...long('LeasherID', 1), 0]
    const edits = Array.from({ length: 65 * 32 * 32 }, (_, i) => {
      const x = Math.floor(i / 1024)
      const y = Math.floor(i / 32) % 32
      const z = i % 32
      const actor = x >= 63 && !y && !z ? (x === 63 ? holder : leashed) : null
      return { x, y, z, block: GOLD, voxelData: actor ? { entities: [actor], transform } : {} }
    })
    await source.apply(edits)
    for (const step of ['paste', 'redo']) {
      if (step === 'redo') {
        await source.undo()
        applyEdits.mockClear()
        await source.redo()
      }
      const batches = applyEdits.mock.calls.map(([batch]) => batch)
      expect(batches.map(batch => batch.length)).toEqual([MAX_WORLD_EDITS_PER_REQUEST, 1024])
      const actors = batches.map(batch => batch.flatMap(edit => edit.voxelData?.entities ?? []))
      expect(actors.filter(group => group.length)).toEqual([[holder, leashed]])
    }
    source.dispose?.()
  })

  it('refuses a paste before writing if the actor cells alone exceed one request', async () => {
    const { source, applyEdits } = fixture()
    await settledTick()
    const transform = { xx: 1, xz: 0, zx: 0, zz: 1, x: 0, y: 0, z: 0 }
    const voxelData = { entities: [[10, 0, 0, 0]], transform }
    const edits = twoBatches().map(cell => ({ ...cell, voxelData }))
    await expect(source.apply(edits)).rejects.toThrow('Too many cells contain entities')
    expect(applyEdits).not.toHaveBeenCalled()
    expect(source.canUndo()).toBe(false)
    source.dispose?.()
  })

  it('keeps only staged cells in history when a later batch fails', async () => {
    const { source, applyEdits, resource } = fixture()
    await settledTick()
    const edits = twoBatches()
    applyEdits
      .mockResolvedValueOnce({ voxelsChanged: MAX_WORLD_EDITS_PER_REQUEST })
      .mockRejectedValueOnce(new Error('second batch failed'))
    await expect(source.apply(edits, undefined, 'Delete')).rejects.toThrow('second batch failed')
    expect(source.history().entries).toEqual([
      { label: 'Delete', count: MAX_WORLD_EDITS_PER_REQUEST }
    ])
    expect(source.canUndo()).toBe(true)
    expect(resource.loadRegions).toHaveBeenCalled()
    applyEdits.mockClear()
    expect(await source.undo()).toBe(true)
    expect(applyEdits).toHaveBeenCalledOnce()
    expect(applyEdits.mock.calls[0]![0]).toHaveLength(MAX_WORLD_EDITS_PER_REQUEST)
    expect(applyEdits.mock.calls[0]![0][0]?.block).toEqual(STONE)
    expect(await source.redo()).toBe(true)
    expect(applyEdits).toHaveBeenCalledTimes(2)
    expect(applyEdits.mock.calls[1]![0]).toHaveLength(MAX_WORLD_EDITS_PER_REQUEST)
    source.dispose?.()
  })

  it('keeps every accepted batch in its original dimension', async () => {
    const { source, setDimension, readBlocks, applyEdits } = fixture()
    await settledTick()
    readBlocks.mockResolvedValue({ palette: [AIR], indices: [0] })
    const firstBatch = Promise.withResolvers<{ voxelsChanged: number }>()
    applyEdits.mockImplementationOnce(() => firstBatch.promise)
    const edits = Array.from({ length: MAX_WORLD_EDITS_PER_REQUEST }, (_, index) => ({
      x: Math.floor(index / 4096),
      y: Math.floor(index / 16) % 256,
      z: index % 16,
      block: GOLD
    }))
    edits.push({ x: 16, y: 0, z: 0, block: GOLD })
    const operation = source.apply(edits)
    await vi.waitFor(() => expect(applyEdits).toHaveBeenCalledTimes(1))
    setDimension('nether')
    await settledTick()
    firstBatch.resolve({ voxelsChanged: MAX_WORLD_EDITS_PER_REQUEST })
    await operation
    expect(applyEdits).toHaveBeenCalledTimes(2)
    expect(applyEdits.mock.calls.map(call => call[1])).toEqual(['overworld', 'overworld'])
    expect(source.canUndo()).toBe(false)
    expect(source.history()).toEqual({ index: 0, entries: [] })
    source.dispose?.()
  })

  it('discards undo and redo entries when reset after Revert', async () => {
    const { source, readBlocks, applyEdits } = fixture()
    await settledTick()
    await source.apply([{ ...CELL, block: GOLD }])
    readBlocks.mockResolvedValue({ palette: [GOLD], indices: [0] })
    await source.apply([{ ...CELL, block: DIAMOND }])
    await source.undo()
    expect(source.canUndo()).toBe(true)
    expect(source.canRedo()).toBe(true)
    const historyGeneration = source.historyGeneration!.value
    await source.reset()
    expect(source.historyGeneration!.value).toBe(historyGeneration + 1)
    expect(source.history()).toEqual({ index: 0, entries: [] })
    expect(source.canUndo()).toBe(false)
    expect(source.canRedo()).toBe(false)
    applyEdits.mockClear()
    expect(await source.undo()).toBe(false)
    expect(await source.redo()).toBe(false)
    expect(applyEdits).not.toHaveBeenCalled()
    source.dispose?.()
  })
})

it('copies mixed world blocks in coordinate order when voxel metadata is omitted', async () => {
  const { source, readBlocks } = fixture()
  try {
    const palette = [STONE, GOLD, DIAMOND]
    const indices = [1, 0, 2, 1, 0, 2, 1, 2]
    readBlocks.mockResolvedValue({ palette, indices })
    const cells = await source.readBox({ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } })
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
    source.dispose?.()
  }
})

it('updates streaming distance for a stationary camera without resetting metadata or history', async () => {
  const f = fixture(4)
  try {
    await settledTick()
    f.source.update?.({ x: 0, y: 64, z: 0 })
    await f.frame()
    expect(f.resource.loadRegionOccupancy).toHaveBeenLastCalledWith(0, 0, 2, 'overworld')
    const epoch = f.source.historyGeneration?.now
    f.setRenderDistance(12)
    await settledTick()
    await f.frame()
    expect(f.resource.loadRegionOccupancy).toHaveBeenLastCalledWith(0, 0, 4, 'overworld')
    expect(f.resource.reloadSummaries).toHaveBeenCalledOnce()
    expect(f.resource.admitLoads).toHaveBeenCalledOnce()
    expect(f.source.historyGeneration?.now).toBe(epoch)
  } finally {
    f.source.dispose?.()
  }
})

describe('world metadata reset lifetime', () => {
  it('settles all pending resets when disposed without waiting for the transport', async () => {
    const { source, resource } = fixture()
    await settledTick()
    const read = Promise.withResolvers<void>()
    resource.reloadSummaries.mockReturnValue(read.promise)
    const first = source.reset(),
      second = source.reset()
    await vi.waitFor(() => expect(resource.reloadSummaries).toHaveBeenCalledTimes(2))
    source.dispose?.()
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    await expect(source.reset()).resolves.toBeUndefined()
    expect(resource.reloadSummaries).toHaveBeenCalledTimes(2)
    read.resolve(undefined)
  })

  it('settles a reset when its parent owner closes and keeps late metadata inert', async () => {
    const parent = createLifetime()
    const { source, resource } = parent.run(() => fixture())
    await settledTick()
    const read = Promise.withResolvers<void>()
    resource.reloadSummaries.mockReturnValue(read.promise)
    const reset = source.reset()
    await vi.waitFor(() => expect(resource.reloadSummaries).toHaveBeenCalledTimes(2))
    const admissions = resource.admitLoads.mock.calls.length
    parent.dispose()
    await expect(reset).resolves.toBeUndefined()
    read.resolve(undefined)
    await Promise.resolve()
    await Promise.resolve()
    expect(resource.admitLoads).toHaveBeenCalledTimes(admissions)
  })

  it('publishes genuine metadata failures and permits a successful retry', async () => {
    const { source, resource } = fixture()
    try {
      await settledTick()
      resource.reloadSummaries.mockRejectedValueOnce(new Error('World summary unavailable'))
      await source.reset()
      expect(source.error()).toBe('World summary unavailable')
      expect(source.editable()).toBe(false)
      await source.reset()
      expect(source.error()).toBeNull()
      expect(source.editable()).toBe(true)
    } finally {
      source.dispose?.()
    }
  })
})

describe('precomputed solid mask queries', () => {
  it('classifies solid blocks, air variants and unloaded cells from section solid masks', async () => {
    const { source, resource, frame } = fixture()
    const STRUCTURE_VOID: StudioBlock = { name: 'minecraft:structure_void', states: {}, version: 1 }
    const CUSTOM_AIR: StudioBlock = { name: 'custom:air', states: {}, version: 1 }
    resource.value.value.occupancy.get.mockReturnValue(0xffff)
    const section = (palette: StudioBlock[], packedPicks: Uint32Array): WorldRegionMesh => ({
      ...mesh(0, 0),
      sectionY: 0,
      palette,
      pickColumns: [{ x: 0, z: 0, yBase: 0, layerCount: 1, packedPicks }]
    })
    // Local cell indices in yBase=0, layerCount=1: x + z * 16 (y = 0)
    resource.loadRegions.mockResolvedValueOnce([
      {
        regionX: 0,
        regionZ: 0,
        sectionY: 0,
        mesh: section(
          [AIR, STONE, STRUCTURE_VOID, CUSTOM_AIR, GOLD],
          Uint32Array.of(0, 0, 1, 1, 2, 2, 3, 3, 4, 4)
        )
      }
    ])
    source.attach({ set: vi.fn(), remove: vi.fn(), clear: vi.fn() })
    await settledTick()
    source.update?.({ x: 0, y: 64, z: 0 })
    await frame()

    expect(source.isSolid(0, 0, 0)).toBe(false)
    expect(source.isSolid(1, 0, 0)).toBe(true)
    expect(source.isSolid(2, 0, 0)).toBe(false)
    expect(source.isSolid(3, 0, 0)).toBe(false)
    expect(source.isSolid(4, 0, 0)).toBe(true)
    expect(source.isSolid(5, 0, 0)).toBe(false)
    expect(source.isSolid(100, 0, 100)).toBe(false)

    expect(source.blockAt({ x: 0, y: 0, z: 0 })).toBeNull()
    expect(source.blockAt({ x: 1, y: 0, z: 0 })).toEqual(STONE)
    expect(source.blockAt({ x: 2, y: 0, z: 0 })).toBeNull()
    expect(source.blockAt({ x: 3, y: 0, z: 0 })).toBeNull()
    expect(source.blockAt({ x: 4, y: 0, z: 0 })).toEqual(GOLD)

    // Replacing the section rebuilds the solid mask for the updated palette.
    resource.loadRegions.mockResolvedValueOnce([
      {
        regionX: 0,
        regionZ: 0,
        sectionY: 0,
        mesh: section([DIAMOND, AIR], Uint32Array.of(0, 0, 1, 1))
      }
    ])
    await source.apply([{ x: 0, y: 0, z: 0, block: DIAMOND }])
    expect(source.isSolid(0, 0, 0)).toBe(true)
    expect(source.isSolid(1, 0, 0)).toBe(false)
    expect(source.blockAt({ x: 0, y: 0, z: 0 })).toEqual(DIAMOND)
    source.dispose?.()
  })
})

it('cancels the queued terrain frame when the parent owner closes', async () => {
  const parent = createLifetime()
  const f = parent.run(() => fixture())
  await settledTick()
  f.source.update?.({ x: 0, y: 64, z: 0 })
  expect(f.frames.size).toBe(1)
  parent.dispose()
  expect(f.frames.size).toBe(0)
  await f.frame()
  expect(f.resource.loadRegionOccupancy).not.toHaveBeenCalled()
})
