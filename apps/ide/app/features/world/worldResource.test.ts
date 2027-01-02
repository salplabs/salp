import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createEffect } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createWorldStudioSource } from '~/features/voxel-studio/adapters/worldStudioSourceModel'
import { openWorldSession } from '@salplabs/ide-runtime/browser/world'

import { createWorldPreviewResource } from './worldResource'
import type {
  WorldBlockEditInput,
  WorldDimension,
  WorldPreviewSession
} from '@salplabs/ide-runtime/protocol'
import type { WorldDraft } from './worldDraft'

const close = vi.fn(async () => undefined)
const cancelLoadsBefore = vi.fn()

vi.mock('@salplabs/ide-runtime/browser/world', async importOriginal => {
  const actual = await importOriginal<typeof import('@salplabs/ide-runtime/browser/world')>()
  return {
    ...actual,
    openWorldSession: vi.fn(async () => ({
      name: 'demo',
      metadata: null,
      close,
      cancelLoadsBefore,
      listChunks: async () => [],
      loadChunks: async () => [],
      loadRegions: async () => [],
      applyEdits: async () => ({ subChunksTouched: 0, voxelsChanged: 0 }),
      readBlocks: async (min: [number, number, number], max: [number, number, number]) => ({
        palette: [{ name: 'minecraft:air', states: {}, version: 1 }],
        indices: Array((max[0] - min[0] + 1) * (max[1] - min[1] + 1) * (max[2] - min[2] + 1)).fill(
          0
        )
      }),
      describeDimension: async () => ({
        columnCount: 0,
        minX: null,
        maxX: null,
        minZ: null,
        maxZ: null,
        anchorX: null,
        anchorZ: null
      }),
      listRegionOccupancy: async () => [],
      save: async () => undefined,
      revert: async () => undefined
    }))
  }
})

function baseSession() {
  return vi.mocked(openWorldSession).getMockImplementation()!('/project', 'worlds/demo')
}

/** Admit a real edit without starting the later operation this test holds open. */
async function seedWorldEdit(resource: ReturnType<typeof createWorldPreviewResource>) {
  await resource.open()
  const session = (await vi.mocked(openWorldSession).mock.results.at(-1)!
    .value) as WorldPreviewSession
  const original = session.applyEdits
  session.applyEdits = async () => ({ subChunksTouched: 1, voxelsChanged: 1 })
  try {
    await resource.applyEdits([
      { x: 7, y: 0, z: 7, block: { name: 'minecraft:stone', states: {}, version: 1 } }
    ])
  } finally {
    session.applyEdits = original
  }
  expect(resource.dirty.value).toBe(true)
}

describe('world draft recovery', () => {
  const stone = { name: 'minecraft:stone', states: {}, version: 1 }
  const gold = { name: 'minecraft:gold_block', states: {}, version: 1 }
  const before: WorldBlockEditInput = {
    x: 1,
    y: 64,
    z: 2,
    block: stone,
    voxelData: { positionData: [10, 0, 0], entities: [[10, 0, 1]] }
  }
  const after: WorldBlockEditInput = {
    ...before,
    block: gold,
    voxelData: { positionData: [10, 0, 2], entities: [[10, 0, 3]] }
  }
  const key = (cell: WorldBlockEditInput, dimension: WorldDimension = 'overworld') =>
    `${dimension}:${cell.x},${cell.y},${cell.z}`

  async function fixture(initial: WorldBlockEditInput = before) {
    const base = await baseSession()
    const state = new Map([[key(initial), structuredClone(initial)]])
    const baseline = structuredClone(state)
    const readBlocks = vi.fn(
      async (
        min: [number, number, number],
        max: [number, number, number],
        dimension: WorldDimension = 'overworld'
      ) => {
        const palette: NonNullable<WorldBlockEditInput['block']>[] = []
        const indices: number[] = []
        const voxelData: Record<number, NonNullable<WorldBlockEditInput['voxelData']>> = {}
        for (let x = min[0]; x <= max[0]; x++)
          for (let y = min[1]; y <= max[1]; y++)
            for (let z = min[2]; z <= max[2]; z++) {
              const cell = state.get(key({ x, y, z }, dimension)) ?? {
                x,
                y,
                z,
                block: stone,
                voxelData: {}
              }
              indices.push(palette.length)
              palette.push(structuredClone(cell.block!))
              voxelData[indices.length - 1] = structuredClone(cell.voxelData ?? {})
            }
        return { palette, indices, voxelData }
      }
    )
    const applyEdits = vi.fn(
      async (edits: WorldBlockEditInput[], dimension: WorldDimension = 'overworld') => {
        for (const cell of edits) state.set(key(cell, dimension), structuredClone(cell))
        return { subChunksTouched: 1, voxelsChanged: edits.length }
      }
    )
    const save = vi.fn(async () => 1)
    const revert = vi.fn(async () => {
      state.clear()
      for (const [k, v] of baseline) state.set(k, structuredClone(v))
      return 1
    })
    vi.mocked(openWorldSession).mockImplementationOnce(
      async () => ({ ...base, readBlocks, applyEdits, save, revert }) as WorldPreviewSession
    )
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    return { resource, state, readBlocks, applyEdits, save, revert }
  }

  it('keeps each dimension’s original NBT through recovery and a second checkpoint', async () => {
    const { resource, state } = await fixture()
    state.set(key(before, 'nether'), before)
    const draft: WorldDraft = {
      version: 1,
      worldPath: 'worlds/demo',
      cells: [
        { dimension: 'overworld', before, after },
        { dimension: 'nether', before, after }
      ]
    }
    expect(await resource.restoreSessionDraft!(draft)).toBe(true)
    expect((await resource.captureSessionDraft!())?.value).toEqual(draft)
    expect(await resource.revert()).toBe(true)
    expect(await resource.captureSessionDraft!()).toBeNull()
    expect(resource.takeRecoveredEdits!('nether')).toEqual([])
    await resource.close()
  })

  it('recovers exact unsaved blocks and NBT after the original viewport has gone', async () => {
    const original = await fixture()
    await original.resource.applyEdits([after])
    const checkpoint = await original.resource.captureSessionDraft!()
    expect(checkpoint?.type).toBe('salp-world-cells-v1')
    expect((checkpoint!.value as WorldDraft).cells).toEqual([
      { dimension: 'overworld', before, after }
    ])
    await original.resource.close()
    const recovered = await fixture()
    expect(await recovered.resource.restoreSessionDraft!(checkpoint!.value)).toBe(true)
    expect(recovered.state.get(key(after))).toEqual(after)
    expect(recovered.resource.dirty.value).toBe(true)
    expect(recovered.save).not.toHaveBeenCalled()
    expect(recovered.resource.takeRecoveredEdits!('overworld')).toEqual([
      { dimension: 'overworld', before, after }
    ])
    expect((await recovered.resource.captureSessionDraft!())?.value).toEqual(checkpoint!.value)
    await recovered.resource.save()
    expect(await recovered.resource.captureSessionDraft!()).toBeNull()
    await recovered.resource.close()
  })

  it('checks every baseline including container and entity NBT before staging recovery', async () => {
    const newer = { ...before, voxelData: { entities: [[10, 9, 9]] } }
    const { resource, applyEdits, state, save } = await fixture(newer)
    const draft: WorldDraft = {
      version: 1,
      worldPath: 'worlds/demo',
      cells: [{ dimension: 'overworld', before, after }]
    }
    expect(await resource.restoreSessionDraft!(draft)).toBe(false)
    expect(applyEdits).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(state.get(key(before))).toEqual(newer)
    expect(resource.dirty.value).toBe(false)
    await resource.close()
  })

  it('accepts an already saved recovery idempotently and does not stage it again', async () => {
    const { resource, applyEdits, save } = await fixture(after)
    expect(
      await resource.restoreSessionDraft!({
        version: 1,
        worldPath: 'worlds/demo',
        cells: [{ dimension: 'overworld', before, after }]
      })
    ).toBe(true)
    expect(applyEdits).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(resource.dirty.value).toBe(false)
    await resource.close()
  })

  it('keeps later edits and Save outside a failed recovery rollback', async () => {
    const { resource, applyEdits, state, save, revert } = await fixture()
    const { promise: held, resolve: failReplay } = Promise.withResolvers<void>()
    applyEdits.mockImplementationOnce(async () => {
      await held
      throw new Error('replay failed')
    })
    const restoring = resource.restoreSessionDraft!({
      version: 1,
      worldPath: 'worlds/demo',
      cells: [{ dimension: 'overworld', before, after }]
    })
    const failed = expect(restoring).rejects.toThrow('replay failed')
    await vi.waitFor(() => expect(applyEdits).toHaveBeenCalledOnce())
    const newer = { ...after, x: 3 }
    const editing = resource.applyEdits([newer])
    const saving = resource.save()
    expect(resource.hasPendingWork!()).toBe(true)
    expect(applyEdits).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    failReplay()
    await failed
    await editing
    expect(await saving).toBe(false)
    await resource.flush!()
    expect(revert).toHaveBeenCalledOnce()
    expect(state.get(key(newer))).toEqual(newer)
    expect(save).not.toHaveBeenCalled()
    expect(await resource.save()).toBe(true)
    expect(save).toHaveBeenCalledOnce()
    await resource.close()
  })

  it('rolls back a failed replay and leaves the world on disk untouched', async () => {
    const { resource, applyEdits, state, save, revert } = await fixture()
    const netherBefore = { ...before, y: 32 }
    const netherAfter = { ...after, y: 32 }
    state.set(key(netherBefore, 'nether'), netherBefore)
    const draft: WorldDraft = {
      version: 1,
      worldPath: 'worlds/demo',
      cells: [
        { dimension: 'overworld', before, after },
        { dimension: 'nether', before: netherBefore, after: netherAfter }
      ]
    }
    applyEdits.mockImplementationOnce(async edits => {
      for (const cell of edits) state.set(key(cell), cell)
      return { subChunksTouched: 1, voxelsChanged: edits.length }
    })
    applyEdits.mockRejectedValueOnce(new Error('replay failed'))
    await expect(resource.restoreSessionDraft!(draft)).rejects.toThrow('replay failed')
    expect(revert).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    expect(state.get(key(before))).toEqual(before)
    expect(resource.dirty.value).toBe(false)
    await resource.close()
  })
})

describe('worldPreviewResource close', () => {
  beforeEach(() => {
    close.mockClear()
    cancelLoadsBefore.mockClear()
    vi.mocked(openWorldSession).mockClear()
  })

  it('allocates fresh load epochs when a retained world pane remounts', async () => {
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    const first = resource.admitLoads()
    await resource.loadRegions([[0, 0]], 'overworld', first)
    const remounted = resource.admitLoads()
    await expect(resource.loadRegions([[0, 0]], 'overworld', remounted)).resolves.toEqual([])
    await expect(resource.loadRegions([[0, 0]], 'overworld', first)).rejects.toMatchObject({
      name: 'AbortError'
    })
    await resource.close()
  })

  it('awaits session close and clears region occupancy', async () => {
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    expect(resource.value.value!.sessionName).toBe('demo')
    await resource.loadRegionOccupancy(1, 2, 1)
    expect(resource.value.value!.occupancy.get(1, 2)).toBe(0)
    await resource.close()
    expect(close).toHaveBeenCalledOnce()
    expect(cancelLoadsBefore).toHaveBeenCalled()
    await expect(resource.open()).rejects.toMatchObject({ name: 'AbortError' })
    expect(resource.value.value!.occupancy.get(1, 2)).toBeUndefined()
  })

  it('opens only one browser session while its project handle is pending', async () => {
    const { promise: root, resolve: resolveRoot } =
      Promise.withResolvers<FileSystemDirectoryHandle | null>()
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo', {
      webRoot: () => root
    })
    const first = resource.open()
    const second = resource.open()
    resolveRoot(null)
    await Promise.all([first, second])
    expect(openWorldSession).toHaveBeenCalledOnce()
    await resource.close()
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes the database even if load cancellation fails and preserves both failures', async () => {
    const base = await baseSession()
    const cancellationFailure = new Error('cancel failed')
    const closeFailure = new Error('database close failed')
    const sessionClose = vi.fn(async () => {
      throw closeFailure
    })
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      cancelLoadsBefore: () => {
        throw cancellationFailure
      },
      close: sessionClose
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    await resource.loadRegionOccupancy(0, 0, 1)
    expect(resource.value.value!.occupancy.get(0, 0)).toBe(0)
    const closing = resource.close()
    expect(resource.close()).toBe(closing)
    await expect(closing).rejects.toMatchObject({ errors: [cancellationFailure, closeFailure] })
    expect(sessionClose).toHaveBeenCalledOnce()
    await expect(resource.open()).rejects.toMatchObject({ name: 'AbortError' })
    expect(resource.value.value!.occupancy.get(0, 0)).toBeUndefined()
  })

  it('releases a late-opened database even if cancelling its loads fails', async () => {
    const base = await baseSession()
    const { promise: opening, resolve: resolveOpen } = Promise.withResolvers<typeof base>()
    vi.mocked(openWorldSession).mockImplementationOnce(() => opening)
    const cancellationFailure = new Error('late cancel failed')
    const sessionClose = vi.fn(async () => undefined)
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    const loading = resource.open()
    await vi.waitFor(() => expect(openWorldSession).toHaveBeenCalledOnce())
    const closing = resource.close()
    resolveOpen({
      ...base,
      cancelLoadsBefore: () => {
        throw cancellationFailure
      },
      close: sessionClose
    })
    await expect(loading).rejects.toBe(cancellationFailure)
    await expect(closing).rejects.toBe(cancellationFailure)
    expect(sessionClose).toHaveBeenCalledOnce()
    await expect(resource.open()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('does not open or publish a world after close during project-handle lookup', async () => {
    const { promise: root, resolve: resolveRoot } =
      Promise.withResolvers<FileSystemDirectoryHandle | null>()
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo', {
      webRoot: () => root
    })
    const loading = resource.open()
    const closing = resource.close()
    resolveRoot(null)
    await expect(loading).rejects.toMatchObject({ name: 'AbortError' })
    await closing
    expect(openWorldSession).not.toHaveBeenCalled()
    expect(resource.value.value!.sessionName).toBe('')
    await expect(resource.open()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports a late session cleanup failure when close races the open', async () => {
    const base = await baseSession()
    const { promise: opening, resolve: resolveOpen } = Promise.withResolvers<typeof base>()
    vi.mocked(openWorldSession).mockImplementationOnce(() => opening)
    const failure = new Error('database close failed')
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    const loading = resource.open()
    await vi.waitFor(() => expect(openWorldSession).toHaveBeenCalledOnce())
    const closing = resource.close()
    const lateClose = vi.fn(async () => {
      throw failure
    })
    resolveOpen({
      ...base,
      close: lateClose
    })
    await expect(loading).rejects.toBe(failure)
    await expect(closing).rejects.toBe(failure)
    expect(lateClose).toHaveBeenCalledOnce()
    await expect(resource.open()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('distinguishes an empty occupancy page from unread regions', async () => {
    const base = await baseSession()
    vi.mocked(openWorldSession).mockResolvedValueOnce({
      ...base,
      listRegionOccupancy: async () => []
    })
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    try {
      await resource.loadRegionOccupancy(-2, 3, 1, 'overworld')
      const index = resource.value.value!.occupancy
      expect(index.get(-3, 4)).toBe(0)
      expect(index.get(-4, 4)).toBeUndefined()
    } finally {
      await resource.close()
    }
  })

  it('forgets occupied regions outside the current page and refreshes them on return', async () => {
    const base = await baseSession()
    const listRegionOccupancy = vi.fn(async (x: number, z: number) => [
      { regionX: x - 1, regionZ: z + 1, columnMask: 0xffff }
    ])
    vi.mocked(openWorldSession).mockResolvedValueOnce({ ...base, listRegionOccupancy })
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    try {
      await resource.loadRegionOccupancy(-2, 3, 1)
      const index = resource.value.value!.occupancy
      expect(index.get(-3, 4)).toBe(0xffff)
      await resource.loadRegionOccupancy(30, 30, 1)
      expect(index.get(-3, 4)).toBeUndefined()
      expect(index.get(29, 31)).toBe(0xffff)
      expect(index.get(30, 30)).toBe(0)
      listRegionOccupancy.mockResolvedValueOnce([])
      await resource.loadRegionOccupancy(-2, 3, 1)
      expect(index.get(-3, 4)).toBe(0)
    } finally {
      await resource.close()
    }
  })

  it('ignores a late page after the camera returns to the loaded page', async () => {
    const base = await baseSession()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof base.listRegionOccupancy>>>()
    const listRegionOccupancy = vi
      .fn(base.listRegionOccupancy)
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(pending.promise)
    vi.mocked(openWorldSession).mockResolvedValueOnce({ ...base, listRegionOccupancy })
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    try {
      await resource.loadRegionOccupancy(0, 0, 2)
      const slow = resource.loadRegionOccupancy(9, 0, 2)
      await vi.waitFor(() => expect(listRegionOccupancy).toHaveBeenCalledTimes(2))
      await resource.loadRegionOccupancy(0, 0, 2)
      pending.resolve([{ regionX: 9, regionZ: 0, columnMask: 1 }])
      await slow
      const index = resource.value.value!.occupancy
      expect(index.get(0, 0)).toBe(0)
      expect(index.get(9, 0)).toBeUndefined()
    } finally {
      await resource.close()
    }
  })

  it('discards occupancy from a dimension that finished loading late', async () => {
    const base = await baseSession()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof base.listRegionOccupancy>>>()
    const listRegionOccupancy = vi.fn(() => pending.promise)
    vi.mocked(openWorldSession).mockResolvedValueOnce({ ...base, listRegionOccupancy })
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    try {
      await resource.reloadSummaries('nether')
      const loading = resource.loadRegionOccupancy(0, 0, 1, 'nether')
      await vi.waitFor(() => expect(listRegionOccupancy).toHaveBeenCalledOnce())
      await resource.reloadSummaries('overworld')
      pending.resolve([{ regionX: 0, regionZ: 0, columnMask: 1 }])
      await loading
      expect(resource.value.value!.occupancy.get(0, 0)).toBeUndefined()
    } finally {
      await resource.close()
    }
  })

  it('clears a summary error on a successful dimension reload', async () => {
    const base = await vi.mocked(openWorldSession).getMockImplementation()!(
      '/project',
      'worlds/demo'
    )
    const describeDimension = vi
      .fn(base.describeDimension)
      .mockRejectedValueOnce(new Error('summary failed'))
    vi.mocked(openWorldSession).mockResolvedValueOnce({ ...base, describeDimension })
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    try {
      await expect(resource.reloadSummaries('nether')).rejects.toThrow('summary failed')
      expect(resource.error.value).toBe('summary failed')
      await resource.reloadSummaries('overworld')
      await whenSettled()
      expect(resource.error.value).toBeNull()
    } finally {
      await resource.close()
    }
  })

  it.each(['edit', 'reload'])(
    'ignores a late %s summary failure from an earlier dimension',
    async kind => {
      const base = await vi.mocked(openWorldSession).getMockImplementation()!(
        '/project',
        'worlds/demo'
      )
      const pending = Promise.withResolvers<never>()
      const describeDimension = vi.fn(base.describeDimension).mockReturnValueOnce(pending.promise)
      vi.mocked(openWorldSession).mockResolvedValueOnce({
        ...base,
        describeDimension,
        applyEdits: async () => ({ subChunksTouched: 1, voxelsChanged: 1 })
      })
      const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
      try {
        const first =
          kind === 'edit'
            ? resource.applyEdits([{ x: 1, y: 0, z: 1, erase: true }], 'nether')
            : resource.reloadSummaries('nether')
        await vi.waitFor(() => expect(describeDimension).toHaveBeenCalledOnce())
        await resource.reloadSummaries('overworld')
        pending.reject(new Error('late failure'))
        if (kind === 'edit') await expect(first).resolves.toMatchObject({ voxelsChanged: 1 })
        else await expect(first).rejects.toThrow('late failure')
        await whenSettled()
        expect(resource.error.value).toBeNull()
      } finally {
        await resource.close()
      }
    }
  )

  it('reports the staged edit when its dimension summary fails', async () => {
    const base = await vi.mocked(openWorldSession).getMockImplementation()!(
      '/project',
      'worlds/demo'
    )
    const describeDimension = vi
      .fn(base.describeDimension)
      .mockRejectedValueOnce(new Error('summary failed'))
    vi.mocked(openWorldSession).mockResolvedValueOnce({
      ...base,
      describeDimension,
      applyEdits: async () => ({ subChunksTouched: 1, voxelsChanged: 1 })
    })
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    try {
      await expect(resource.applyEdits([{ x: 1, y: 0, z: 1, erase: true }])).resolves.toMatchObject(
        { voxelsChanged: 1 }
      )
      await whenSettled()
      expect(resource.dirty.value).toBe(true)
      expect(resource.error.value).toBe('summary failed')
      await resource.reloadSummaries()
      expect(resource.error.value).toBeNull()
    } finally {
      await resource.close()
    }
  })

  it('does not publish a delayed dimension summary after closing', async () => {
    const base = await baseSession()
    const { promise: description, resolve: resolveDescription } =
      Promise.withResolvers<Awaited<ReturnType<typeof base.describeDimension>>>()
    const describeDimension = vi.fn(() => description)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({ ...base, describeDimension }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    const reload = resource.reloadSummaries()
    await vi.waitFor(() => expect(describeDimension).toHaveBeenCalledOnce())
    const closing = resource.close()
    resolveDescription({
      columnCount: 1,
      minX: 0,
      maxX: 0,
      minZ: 0,
      maxZ: 0,
      anchorX: 0,
      anchorZ: 0
    })
    await expect(reload).rejects.toMatchObject({ name: 'AbortError' })
    await closing
    expect(resource.value.value!.descriptor.columnCount).toBe(0)
    expect(resource.revision.value).toBe(0)
    expect(resource.error.value).toBeNull()
  })

  it('waits for an in-flight world edit before closing its session', async () => {
    const base = await baseSession()
    const { promise: edit, resolve: finishEdit } =
      Promise.withResolvers<Awaited<ReturnType<typeof base.applyEdits>>>()
    const applyEdits = vi.fn(() => edit)
    const sessionClose = vi.fn(async () => undefined)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      applyEdits,
      close: sessionClose
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    const applying = resource.applyEdits([
      {
        x: 0,
        y: 0,
        z: 0,
        block: { name: 'minecraft:stone', states: {}, version: 1 }
      }
    ])
    await vi.waitFor(() => expect(applyEdits).toHaveBeenCalledOnce())
    const closing = resource.close()
    expect(sessionClose).not.toHaveBeenCalled()
    finishEdit({ subChunksTouched: 1, voxelsChanged: 1 })
    await expect(applying).rejects.toMatchObject({ name: 'AbortError' })
    await closing
    expect(sessionClose).toHaveBeenCalledOnce()
  })

  it('flushes an edit from a pane that has already unmounted before checking dirtiness', async () => {
    const base = await baseSession()
    const { promise: edit, resolve: finishEdit } =
      Promise.withResolvers<Awaited<ReturnType<typeof base.applyEdits>>>()
    const applyEdits = vi.fn(() => edit)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({ ...base, applyEdits }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    const applying = resource.applyEdits([
      {
        x: 0,
        y: 0,
        z: 0,
        block: { name: 'minecraft:stone', states: {}, version: 1 }
      }
    ])
    await vi.waitFor(() => expect(applyEdits).toHaveBeenCalledOnce())
    expect(resource.hasPendingWork?.()).toBe(true)
    let flushed = false
    const flushing = resource.flush().then(() => {
      flushed = true
    })
    expect(flushed).toBe(false)
    expect(resource.dirty.value).toBe(false)
    finishEdit({ subChunksTouched: 1, voxelsChanged: 1 })
    await Promise.all([applying, flushing])
    expect(flushed).toBe(true)
    expect(resource.hasPendingWork?.()).toBe(false)
    expect(resource.dirty.value).toBe(true)
    await resource.close()
  })

  it('drains every in-flight edit even when one edit fails', async () => {
    const base = await baseSession()
    const failure = new Error('first edit failed')
    let failFirst!: () => void
    let finishSecond!: (value: Awaited<ReturnType<typeof base.applyEdits>>) => void
    const firstEdit = new Promise<Awaited<ReturnType<typeof base.applyEdits>>>((_, reject) => {
      failFirst = () => reject(failure)
    })
    const secondEdit = new Promise<Awaited<ReturnType<typeof base.applyEdits>>>(resolve => {
      finishSecond = resolve
    })
    const applyEdits = vi
      .fn()
      .mockImplementationOnce(() => firstEdit)
      .mockImplementationOnce(() => secondEdit)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({ ...base, applyEdits }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    const edit = { x: 0, y: 0, z: 0, block: { name: 'minecraft:stone', states: {}, version: 1 } }
    const first = resource.applyEdits([edit]).catch(cause => cause)
    const second = resource.applyEdits([edit])
    await vi.waitFor(() => expect(applyEdits).toHaveBeenCalledTimes(2))
    let flushed = false
    const flushing = resource.flush().finally(() => {
      flushed = true
    })
    failFirst()
    expect(await first).toBe(failure)
    expect(flushed).toBe(false)
    finishSecond({ subChunksTouched: 1, voxelsChanged: 1 })
    await second
    await expect(flushing).rejects.toBe(failure)
    expect(flushed).toBe(true)
    await resource.close()
  })

  it('waits for a started save before releasing the world session', async () => {
    const base = await baseSession()
    const { promise: saving, resolve: finishSave } = Promise.withResolvers<number>()
    const save = vi.fn(() => saving)
    const sessionClose = vi.fn(async () => undefined)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      save,
      close: sessionClose
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    await seedWorldEdit(resource)
    const savingResource = resource.save()
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    const closing = resource.close()
    expect(sessionClose).not.toHaveBeenCalled()
    finishSave(1)
    await expect(savingResource).resolves.toBe(true)
    await closing
    expect(sessionClose).toHaveBeenCalledOnce()
    expect(resource.dirty.value).toBe(false)
    await expect(resource.save()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('keeps a newer world edit dirty when it finishes during Save', async () => {
    const base = await baseSession()
    const { promise: saving, resolve: finishSave } = Promise.withResolvers<number>()
    const save = vi.fn(() => saving)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      save,
      applyEdits: async () => ({ subChunksTouched: 1, voxelsChanged: 1 })
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    await seedWorldEdit(resource)
    const savingResource = resource.save()
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    await resource.applyEdits([
      {
        x: 0,
        y: 0,
        z: 0,
        block: { name: 'minecraft:stone', states: {}, version: 1 }
      }
    ])
    finishSave(1)
    await expect(savingResource).resolves.toBe(true)
    expect(resource.dirty.value).toBe(true)
    await resource.close()
  })

  async function seededRevert(base: WorldPreviewSession, reverting: Promise<number>) {
    const revert = vi.fn(() => reverting)
    const applyEdits = vi.fn(async () => ({ subChunksTouched: 1, voxelsChanged: 1 }))
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      revert,
      applyEdits
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    await seedWorldEdit(resource)
    return { resource, revert, applyEdits }
  }

  it('admits newer edits after a pending Revert has discarded the prior overlay', async () => {
    const base = await baseSession()
    const { promise: reverting, resolve: finishRevert } = Promise.withResolvers<number>()
    const { resource, revert, applyEdits } = await seededRevert(base, reverting)
    const discard = resource.revert()
    await vi.waitFor(() => expect(revert).toHaveBeenCalledOnce())
    const painting = resource.applyEdits([{ x: 1, y: 0, z: 0, erase: true }])
    try {
      await Promise.resolve()
      await Promise.resolve()
      expect(applyEdits).not.toHaveBeenCalled()
    } finally {
      finishRevert(1)
      await Promise.all([discard, painting])
      expect(resource.dirty.value).toBe(true)
      await resource.close()
    }
    expect(applyEdits).toHaveBeenCalledOnce()
  })

  it('waits for accepted edits before sending Revert to the host', async () => {
    const base = await baseSession()
    const { promise: editing, resolve: finishEdit } =
      Promise.withResolvers<Awaited<ReturnType<typeof base.applyEdits>>>()
    const applyEdits = vi.fn(() => editing)
    const revert = vi.fn(async () => 1)
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      revert,
      applyEdits
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    await seedWorldEdit(resource)
    const painting = resource.applyEdits([{ x: 1, y: 0, z: 0, erase: true }])
    await vi.waitFor(() => expect(applyEdits).toHaveBeenCalledOnce())
    const discard = resource.revert()
    try {
      await Promise.resolve()
      await Promise.resolve()
      expect(revert).not.toHaveBeenCalled()
    } finally {
      finishEdit({ subChunksTouched: 1, voxelsChanged: 1 })
      await Promise.all([painting, discard])
      expect(resource.dirty.value).toBe(false)
      await resource.close()
    }
    expect(revert).toHaveBeenCalledOnce()
  })

  it('releases queued edits when Revert fails while preserving the discard failure', async () => {
    const base = await baseSession()
    const failure = new Error('discard failed')
    let failRevert!: () => void
    const reverting = new Promise<number>((_, reject) => {
      failRevert = () => reject(failure)
    })
    const { resource, revert, applyEdits } = await seededRevert(base, reverting)
    const discard = resource.revert()
    const rejected = expect(discard).rejects.toBe(failure)
    await vi.waitFor(() => expect(revert).toHaveBeenCalledOnce())
    const painting = resource.applyEdits([{ x: 1, y: 0, z: 0, erase: true }])
    try {
      await Promise.resolve()
      await Promise.resolve()
      expect(applyEdits).not.toHaveBeenCalled()
    } finally {
      failRevert()
      await rejected
      await painting
    }
    expect(resource.dirty.value).toBe(true)
    expect(resource.error.value).toBe('discard failed')
    expect(applyEdits).toHaveBeenCalledOnce()
    await resource.close()
  })

  it('keeps admission order across consecutive Reverts without blocking earlier queued edits', async () => {
    const base = await baseSession()
    let finishFirst!: () => void
    let finishSecond!: () => void
    const first = new Promise<number>(resolve => {
      finishFirst = () => resolve(1)
    })
    const second = new Promise<number>(resolve => {
      finishSecond = () => resolve(1)
    })
    const revert = vi
      .fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second)
    const editedX: number[] = []
    const applyEdits = vi.fn(async (edits: Parameters<typeof base.applyEdits>[0]) => {
      editedX.push(edits[0]!.x)
      return { subChunksTouched: 1, voxelsChanged: 1 }
    })
    vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
      ...base,
      revert,
      applyEdits
    }))
    const resource = createWorldPreviewResource('world:demo', '/project', 'worlds/demo')
    await resource.open()
    await seedWorldEdit(resource)
    const firstDiscard = resource.revert()
    await vi.waitFor(() => expect(revert).toHaveBeenCalledOnce())
    const firstEdit = resource.applyEdits([{ x: 1, y: 0, z: 0, erase: true }])
    const secondDiscard = resource.revert()
    const secondEdit = resource.applyEdits([{ x: 2, y: 0, z: 0, erase: true }])
    try {
      finishFirst()
      await vi.waitFor(() => expect(revert).toHaveBeenCalledTimes(2))
      expect(editedX).toEqual([1])
      finishSecond()
      await Promise.all([firstDiscard, firstEdit, secondDiscard, secondEdit])
      expect(editedX).toEqual([1, 2])
      expect(resource.dirty.value).toBe(true)
    } finally {
      finishFirst()
      finishSecond()
      await Promise.allSettled([firstDiscard, firstEdit, secondDiscard, secondEdit])
      await resource.close()
    }
  })
})

it('isolates world restoration subscriptions from session, loading and summary publication', async () => {
  const scope = createLifetime()
  const observed = vi.fn()
  const resource = scope.run(() => {
    const resource = createWorldPreviewResource('world:stable-field', '/project', 'worlds/demo')
    createEffect(() => resource.restoredGeneration!(), observed)
    return resource
  })
  await whenSettled()
  expect(observed).toHaveBeenCalledTimes(1)
  await resource.reloadSummaries('overworld')
  await whenSettled()
  await resource.reloadSummaries('nether')
  await whenSettled()
  expect(observed).toHaveBeenCalledTimes(1)
  await resource.close()
  scope.dispose()
})

it('shows a damaged world without letting it be edited', async () => {
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1)
  )
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const base = await baseSession()
  const applyEdits = vi.fn(async () => ({ subChunksTouched: 1, voxelsChanged: 1 }))
  vi.mocked(openWorldSession).mockImplementationOnce(async () => ({
    ...base,
    applyEdits,
    damage: 'table 000005 is missing'
  }))
  const scope = createLifetime()
  const resource = scope.run(() =>
    createWorldPreviewResource('world:damaged', '/project', 'worlds/demo')
  )
  const source = scope.run(() =>
    createWorldStudioSource({
      resource: () => resource,
      dimension: () => 'overworld',
      renderDistance: () => 4
    })
  )
  await vi.waitFor(() => expect(source.damage?.()).toBe('table 000005 is missing'))
  expect(source.loading()).toBeNull()
  expect(source.error()).toBeNull()
  expect(source.editable()).toBe(false)
  await expect(resource.applyEdits([{ x: 0, y: 0, z: 0 }])).rejects.toThrow('read only')
  expect(applyEdits).not.toHaveBeenCalled()
  expect(resource.dirty.value).toBe(false)
  source.dispose?.()
  await resource.close()
  scope.dispose()
  vi.unstubAllGlobals()
})

it('admits retained world metadata once instead of reloading its own summary publications', async () => {
  const scope = createLifetime()
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1)
  )
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const resource = scope.run(() =>
    createWorldPreviewResource('world:single-admission', '/project', 'worlds/demo')
  )
  const summaries = resource.reloadSummaries
  const reload = vi.spyOn(resource, 'reloadSummaries').mockImplementation(dimension => {
    // Bound the broken implementation so the regression reports the feedback
    // loop rather than keeping the test process busy forever.
    return reload.mock.calls.length > 3 ? Promise.resolve() : summaries(dimension)
  })
  const source = scope.run(() =>
    createWorldStudioSource({
      resource: () => resource,
      dimension: () => 'overworld',
      renderDistance: () => 4
    })
  )
  try {
    await vi.waitFor(() => expect(source.loading()).toBeNull())
    await whenSettled()
    expect(reload).toHaveBeenCalledOnce()
    expect(source.error()).toBeNull()
    expect(source.editable()).toBe(true)
  } finally {
    source.dispose?.()
    await resource.close()
    scope.dispose()
    vi.unstubAllGlobals()
  }
})
