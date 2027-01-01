import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import {
  EMPTY_STRUCTURE_VOXEL_CHANGES,
  type StructureRegionPreview,
  type StructureScenePatch,
  type StructureSceneSnapshot
} from './contracts'
import { createProgressiveStructureSession } from './progressiveStructureSession'

function region(x: number): StructureRegionPreview {
  const mesh = () => ({
    quads: new Uint32Array(),
    groups: []
  })
  return {
    key: { x, y: 0, z: 0 },
    mesh: mesh(),
    secondaryMesh: mesh(),
    pickBlocks: [],
    secondaryPickBlocks: []
  }
}

function snapshot(): StructureSceneSnapshot {
  return {
    generation: 0,
    size: { x: 320, y: 1, z: 1 },
    palette: [{ name: 'minecraft:stone', states: {}, version: 1 }],
    primary: { kind: 'u8', data: new Uint8Array(320).fill(1) },
    secondary: { kind: 'u8', data: new Uint8Array(320) },
    regions: []
  }
}

function regionPatch(generation: number, keys: Array<{ x: number }>): StructureScenePatch {
  return {
    generation,
    voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
    regions: keys.map(key => region(key.x))
  }
}
function host() {
  return {
    loadRegions: vi.fn(
      async (generation: number, keys: Array<{ x: number }>): Promise<StructureScenePatch | null> =>
        regionPatch(generation, keys)
    ),
    applyEdits: vi.fn(async (): Promise<StructureScenePatch> => ({
      generation: 1,
      voxels: {
        index: Uint32Array.of(0),
        primary: Int32Array.of(-1),
        secondary: Int32Array.of(-1)
      },
      regions: [region(0)]
    })),
    undo: vi.fn(async () => null),
    redo: vi.fn(async () => null),
    resize: vi.fn(async () => snapshot()),
    write: vi.fn(async () => new Uint8Array()),
    close: vi.fn(async () => undefined)
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('returns the header before meshing and hydrates bounded center-first batches only while subscribed', async () => {
  const backend = host()
  const session = createProgressiveStructureSession(snapshot(), backend)
  expect((await session.preview()).regions).toHaveLength(0)
  expect(backend.loadRegions).not.toHaveBeenCalled()
  const listener = vi.fn()
  session.subscribePreview!(listener)
  expect(backend.loadRegions).not.toHaveBeenCalled()
  await vi.runAllTimersAsync()
  expect(backend.loadRegions.mock.calls.map(([, keys]) => keys.length)).toEqual([4, 4, 2])
  expect(backend.loadRegions.mock.calls[0]![1].map(key => key.x)).toEqual([4, 5, 3, 6])
  expect(listener).toHaveBeenCalledTimes(3)
  expect((await session.preview()).regions).toHaveLength(10)
  await session.close()
})

it.each(['resize', 'reset'])('keeps the session closed after a queued %s', async operation => {
  const backend = host()
  backend.applyEdits.mockResolvedValueOnce({
    generation: 1,
    reset: { ...snapshot(), generation: 1 },
    voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
    regions: []
  })
  const session = createProgressiveStructureSession(snapshot(), backend)
  const edit = operation === 'resize' ? session.resize(snapshot().size) : session.applyEdits([])
  await Promise.all([edit, session.close()])
  await expect(session.preview()).rejects.toMatchObject({ code: 'closed' })
  await expect(session.write()).rejects.toMatchObject({ code: 'closed' })
  expect(backend.write).not.toHaveBeenCalled()
})

it('hydrates the resized scene when the first batch is queued behind resize', async () => {
  const backend = host()
  const resize = Promise.withResolvers<StructureSceneSnapshot>()
  backend.resize.mockReturnValueOnce(resize.promise)
  const session = createProgressiveStructureSession(snapshot(), backend)
  const onError = vi.fn()
  session.subscribePreview!(vi.fn(), onError)
  const resizing = session.resize(snapshot().size)
  await vi.advanceTimersByTimeAsync(0)
  expect(backend.loadRegions).not.toHaveBeenCalled()
  resize.resolve({ ...snapshot(), generation: 1 })
  await resizing
  await session.preview()
  expect(onError).not.toHaveBeenCalled()
  await vi.runAllTimersAsync()
  expect(backend.loadRegions.mock.calls.map(([generation]) => generation)).toEqual([1, 1, 1])
  expect((await session.preview()).regions).toHaveLength(10)
  await session.close()
})

it('orders edits with hydration and requests remaining regions from the new generation', async () => {
  const backend = host()
  const session = createProgressiveStructureSession(snapshot(), backend)
  session.subscribePreview!(vi.fn())
  await vi.advanceTimersByTimeAsync(0)
  expect(backend.loadRegions).toHaveBeenCalledTimes(1)
  const edited = await session.applyEdits([])
  expect(edited.sceneGeneration).toBe(1)
  await vi.runAllTimersAsync()
  expect(backend.loadRegions.mock.calls.slice(1).every(([generation]) => generation === 1)).toBe(
    true
  )
  expect((await session.preview()).primaryBlockIndices?.[0]).toBe(-1)
  expect((await session.preview()).regions).toHaveLength(10)
  await session.close()
})

it('retries an expired transport with fresh requests without skipping the failed batch', async () => {
  const backend = host()
  backend.loadRegions.mockRejectedValueOnce(new Error('transport token expired or unknown'))
  const session = createProgressiveStructureSession(snapshot(), backend)
  const listener = vi.fn(),
    onError = vi.fn()
  session.subscribePreview!(listener, onError)
  await vi.advanceTimersByTimeAsync(0)
  expect(backend.loadRegions).toHaveBeenCalledOnce()
  expect(listener).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(99)
  expect(backend.loadRegions).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(backend.loadRegions).toHaveBeenCalledTimes(2)
  expect(backend.loadRegions.mock.calls[1]).toEqual(backend.loadRegions.mock.calls[0])
  await vi.runAllTimersAsync()
  expect((await session.preview()).regions).toHaveLength(10)
  expect(listener).toHaveBeenCalledTimes(3)
  expect(onError).not.toHaveBeenCalled()
  await session.close()
})

it.each(['empty', 'stale', 'partial'] as const)(
  'keeps %s batch responses pending until all regions arrive',
  async response => {
    const backend = host()
    backend.loadRegions.mockImplementationOnce(async (generation, keys) =>
      response === 'empty'
        ? null
        : {
            generation: response === 'stale' ? generation - 1 : generation,
            voxels: EMPTY_STRUCTURE_VOXEL_CHANGES,
            regions: keys
              .slice(0, response === 'partial' ? 1 : keys.length)
              .map(key => region(key.x))
          }
    )
    const session = createProgressiveStructureSession(snapshot(), backend)
    const onError = vi.fn()
    session.subscribePreview!(vi.fn(), onError)
    await vi.runAllTimersAsync()
    expect((await session.preview()).regions).toHaveLength(10)
    expect(onError).not.toHaveBeenCalled()
    const requested = backend.loadRegions.mock.calls[1]![1].map(key => key.x)
    expect(requested).toContain(5)
    expect(requested.includes(4)).toBe(response !== 'partial')
    await session.close()
  }
)

it('preserves loaded regions and orders edits before a delayed retry', async () => {
  const backend = host()
  backend.loadRegions
    .mockImplementationOnce(async (generation, keys) => regionPatch(generation, keys))
    .mockRejectedValueOnce(new Error('transport failed'))
  const session = createProgressiveStructureSession(snapshot(), backend)
  const onError = vi.fn()
  session.subscribePreview!(vi.fn(), onError)
  await vi.advanceTimersByTimeAsync(0)
  const loaded = (await session.preview()).regions!
  await vi.advanceTimersByTimeAsync(1)
  expect(backend.loadRegions).toHaveBeenCalledTimes(2)
  await session.applyEdits([])
  await vi.runAllTimersAsync()
  const preview = await session.preview()
  expect(preview.regions).toHaveLength(10)
  for (const entry of loaded) expect(preview.regions).toContain(entry)
  expect(backend.loadRegions.mock.calls.slice(2).every(([generation]) => generation === 1)).toBe(
    true
  )
  expect(onError).not.toHaveBeenCalled()
  await session.close()
})

it.each(['unsubscribe', 'close'] as const)('cancels a delayed retry on %s', async action => {
  const backend = host()
  backend.loadRegions.mockRejectedValueOnce(new Error('transport failed'))
  const session = createProgressiveStructureSession(snapshot(), backend)
  const listener = vi.fn(),
    onError = vi.fn()
  const stop = session.subscribePreview!(listener, onError)
  await vi.advanceTimersByTimeAsync(0)
  if (action === 'close') await session.close()
  else stop()
  await vi.runAllTimersAsync()
  expect(backend.loadRegions).toHaveBeenCalledOnce()
  expect(listener).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
  if (action === 'unsubscribe') {
    session.subscribePreview!(listener, onError)
    await vi.runAllTimersAsync()
    expect((await session.preview()).regions).toHaveLength(10)
  }
  await session.close()
})

it('stops unsubscribed hydration and never republishes after close while draining admitted work', async () => {
  const backend = host()
  const { promise: closeGate, resolve: finishClose } = Promise.withResolvers<void>()
  backend.close.mockImplementationOnce(async () => {
    await closeGate
  })
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  backend.loadRegions.mockImplementationOnce(async (generation, keys) => {
    await gate
    return regionPatch(generation, keys)
  })
  const session = createProgressiveStructureSession(snapshot(), backend)
  const listener = vi.fn()
  const stop = session.subscribePreview!(listener)
  stop()
  await vi.runAllTimersAsync()
  expect(backend.loadRegions).not.toHaveBeenCalled()
  session.subscribePreview!(listener)
  vi.advanceTimersByTime(0)
  await Promise.resolve()
  expect(backend.loadRegions).toHaveBeenCalledTimes(1)
  const edit = session.applyEdits([])
  const write = session.write()
  const close = session.close()
  expect(session.close()).toBe(close)
  expect(backend.close).not.toHaveBeenCalled()
  await expect(session.preview()).rejects.toMatchObject({ code: 'closed' })
  await expect(session.undo()).rejects.toMatchObject({ code: 'closed' })
  release()
  await edit
  await write
  await vi.waitFor(() => expect(backend.close).toHaveBeenCalledOnce())
  expect(backend.applyEdits.mock.invocationCallOrder[0]).toBeLessThan(
    backend.write.mock.invocationCallOrder[0]!
  )
  expect(backend.write.mock.invocationCallOrder[0]).toBeLessThan(
    backend.close.mock.invocationCallOrder[0]!
  )
  finishClose()
  await close
  await vi.runAllTimersAsync()
  expect(backend.close).toHaveBeenCalledOnce()
  expect(listener).not.toHaveBeenCalled()
  expect(backend.loadRegions).toHaveBeenCalledTimes(1)
})

it('bounds retries, reports a persistent failure once and still closes the retained host', async () => {
  const backend = host()
  backend.write.mockRejectedValueOnce(new Error('write failed'))
  backend.close.mockRejectedValueOnce(new Error('close failed'))
  backend.loadRegions.mockRejectedValue(new Error('mesh failed'))
  const session = createProgressiveStructureSession(snapshot(), backend)
  const onError = vi.fn()
  session.subscribePreview!(vi.fn(), onError)
  await vi.runAllTimersAsync()
  expect(onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: expect.stringMatching(/after 3 attempts: mesh failed.*Reload/)
    })
  )
  expect(backend.loadRegions).toHaveBeenCalledTimes(3)
  expect((await session.preview()).regions).toHaveLength(0)
  await expect(session.write()).rejects.toThrow('write failed')
  const close = session.close()
  await expect(close).rejects.toThrow('close failed')
  expect(session.close()).toBe(close)
  expect(backend.close).toHaveBeenCalledOnce()
})

it('starts a new hydration attempt after resizing a failed scene', async () => {
  const backend = host()
  backend.loadRegions.mockRejectedValue(new Error('mesh failed'))
  const session = createProgressiveStructureSession(snapshot(), backend)
  const onError = vi.fn()
  session.subscribePreview!(vi.fn(), onError)
  await vi.runAllTimersAsync()
  expect(onError).toHaveBeenCalledOnce()
  backend.loadRegions.mockImplementation(async (generation, keys) => regionPatch(generation, keys))
  await session.resize({ x: 320, y: 1, z: 1 })
  await vi.runAllTimersAsync()
  expect((await session.preview()).regions).toHaveLength(10)
  expect(onError).toHaveBeenCalledOnce()
  await session.close()
})

it('serializes lossless block reads with edits and rejects reads after close', async () => {
  const backend = {
    ...host(),
    readBlocks: vi.fn(async () => ({
      palette: [],
      indices: [],
      voxelData: { 0: { positionData: [10, 0, 0] } }
    }))
  }
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  const { promise: started, resolve: begin } = Promise.withResolvers<void>()
  backend.applyEdits.mockImplementationOnce(async () => {
    begin()
    await gate
    return { generation: 1, voxels: EMPTY_STRUCTURE_VOXEL_CHANGES, regions: [] }
  })
  const session = createProgressiveStructureSession(snapshot(), backend)
  const edit = session.applyEdits([])
  await started
  const reading = session.readBlocks!([0, 0, 0], [0, 0, 0], 'secondary')
  expect(backend.readBlocks).not.toHaveBeenCalled()
  release()
  await edit
  const read = await reading
  expect(read.voxelData).toEqual({ 0: { positionData: [10, 0, 0] } })
  expect(backend.readBlocks).toHaveBeenCalledWith([0, 0, 0], [0, 0, 0], 'secondary')
  await session.close()
  await expect(session.readBlocks!([0, 0, 0], [0, 0, 0])).rejects.toMatchObject({ code: 'closed' })
})

it('reports when hydration ends: completion once all regions arrive, a failure when they never do', async () => {
  const backend = host()
  const session = createProgressiveStructureSession(snapshot(), backend)
  const listener = vi.fn()
  session.subscribePreview!(listener)
  await vi.runAllTimersAsync()
  expect(listener).toHaveBeenLastCalledWith(
    expect.objectContaining({ regions: expect.any(Array) }),
    true
  )
  expect(listener.mock.calls.filter(call => call[1] === true)).toHaveLength(1)
  const late = vi.fn()
  session.subscribePreview!(late)
  await vi.runAllTimersAsync()
  expect(late).toHaveBeenCalledExactlyOnceWith(expect.anything(), true)
  await session.close()

  // Stale batches stay pending and retry, so a backend that never delivers
  // ends in a reported failure instead of a completion with missing regions.
  const stale = host()
  stale.loadRegions.mockImplementation(async () => null as unknown as StructureScenePatch)
  const failing = createProgressiveStructureSession(snapshot(), stale)
  const never = vi.fn()
  const onError = vi.fn()
  failing.subscribePreview!(never, onError)
  await vi.runAllTimersAsync()
  expect(onError).toHaveBeenCalledOnce()
  expect(never).not.toHaveBeenCalledWith(expect.anything(), true)
  await failing.close()
})
