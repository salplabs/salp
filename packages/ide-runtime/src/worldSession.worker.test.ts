import { expect, it, vi } from 'vite-plus/test'
import { serviceWorker } from './test/serviceWorker'
import type { Request, WorldRequest } from '@salplabs/protocol'
import { framedDispatch, frameCall } from './test/serviceFixtures'
const artifacts = vi.hoisted(() => ({ loadWorldWasm: vi.fn() }))
const decode = vi.hoisted(() => ({ chunks: vi.fn(), regions: vi.fn() }))
vi.mock('./wasmArtifacts', () => artifacts)
vi.mock('./worldPreviewBinary', () => ({
  decodeWorldChunkOutcomes: decode.chunks,
  decodeWorldRegionOutcomes: decode.regions
}))
const { call: dispatch } = serviceWorker(() => import('./worldSession.worker'))
const service = (request: WorldRequest) => frameCall({ domain: 'world', request })
function worldService(handler: (request: WorldRequest) => unknown) {
  return {
    dispatch: vi.fn(framedDispatch(async request => handler(request.request as WorldRequest))),
    registerProjectRoot: vi.fn(),
    unregisterProjectRoot: vi.fn()
  }
}
it('preserves structured failures without losing filesystem details', async () => {
  const failure = {
    code: 'permission-denied',
    message: 'Cannot write world',
    paths: ['world/db'],
    causes: ['denied']
  }
  artifacts.loadWorldWasm.mockResolvedValue(
    worldService(() => {
      throw failure
    })
  )
  expect(
    (
      await dispatch(
        service({ type: 'applyEdits', sessionId: 'world-1', edits: [], dimension: null })
      )
    )[0]
  ).toEqual({ id: 1, ok: false, error: failure })
})
it('revokes queued generations immediately and serializes cancellation as a protocol error', async () => {
  const mod = worldService(() => ({ domain: 'world', response: { type: 'empty' } }))
  artifacts.loadWorldWasm.mockResolvedValue(mod)
  // The load has been admitted but has not reached the service when cancel arrives.
  const load = dispatch(
    service({
      type: 'loadChunks',
      sessionId: 'world-1',
      request: { chunks: [[0, 0]], generation: 1, dimension: null }
    })
  )
  const cancel = dispatch(
    service({ type: 'cancelChunkLoads', sessionId: 'world-1', generation: 2 })
  )
  expect((await load)[0]).toMatchObject({
    ok: false,
    error: { code: 'cancelled', message: 'Obsolete world preview generation' }
  })
  await cancel
  expect(mod.dispatch).toHaveBeenCalledOnce()
})
it('forwards generated occupancy and preview envelopes intact', async () => {
  const failure = { code: 'invalid-input', message: 'invalid batch', paths: [], causes: [] }
  const handler = vi.fn((_request: WorldRequest) => {
    throw failure
  })
  artifacts.loadWorldWasm.mockResolvedValue(worldService(handler))
  const requests: WorldRequest[] = [
    {
      type: 'listRegionOccupancy',
      sessionId: 'world-1',
      request: { centerX: -2, centerZ: 3, radius: 17, dimension: -7 }
    },
    {
      type: 'loadChunks',
      sessionId: 'world-1',
      request: { chunks: [[-1, 2]], dimension: -7, generation: 3 }
    },
    {
      type: 'loadRegions',
      sessionId: 'world-1',
      request: {
        regions: [[3, -4]],
        dimension: null,
        generation: 3,
        partitioned: true,
        sections: [[3, -2, -4]]
      }
    }
  ]
  for (const request of requests) {
    expect((await dispatch(service(request)))[0]).toMatchObject({ ok: false, error: failure })
    expect(handler).toHaveBeenLastCalledWith(request)
  }
})
const meshes = (bytes: number[]) => ({
  domain: 'world',
  response: { type: 'previewMeshes', meshes: new Uint8Array(bytes) }
})
const load = (request: WorldRequest, decode: 'worldChunks' | 'worldRegions') => ({
  ...frameCall({ domain: 'world', request }),
  decode
})

it('meshes, decodes and transfers chunk outcomes in one worker call', async () => {
  artifacts.loadWorldWasm.mockResolvedValue(worldService(() => meshes([1, 2])))
  const buffer = new ArrayBuffer(16)
  const chunks = [
    { preview: { packedQuads: new Int32Array(buffer), packedPickBlocks: new Uint32Array(buffer) } }
  ]
  decode.chunks.mockReturnValue(chunks)
  const [reply, options] = await dispatch(
    load(
      {
        type: 'loadChunks',
        sessionId: 'world-1',
        request: { chunks: [[0, 0]], generation: 0, dimension: null }
      },
      'worldChunks'
    )
  )
  expect(reply.result).toBe(chunks)
  expect(decode.chunks).toHaveBeenCalledWith(new Uint8Array([1, 2]))
  expect(decode.regions).not.toHaveBeenCalled()
  expect(options.transfer).toEqual([buffer])
})

it.each([false, true])(
  'releases the temporary world root after session ownership is established (failure=%s)',
  async fail => {
    const mod = worldService(() => {
      if (fail) throw new Error('open failed')
      return {
        domain: 'world',
        response: { type: 'sessionOpened', sessionId: 'world-1', name: 'demo', metadata: {} }
      }
    })
    artifacts.loadWorldWasm.mockResolvedValue(mod)
    const [reply] = await dispatch({
      ...service({ type: 'openSession', projectPath: 'browser-root-1', worldPath: 'worlds/demo' }),
      root: {} as FileSystemDirectoryHandle,
      rootPath: 'browser-root-1'
    })
    expect(reply.ok).toBe(!fail)
    const registered = mod.registerProjectRoot.mock.calls[0]![0]
    expect(mod.unregisterProjectRoot).toHaveBeenCalledExactlyOnceWith(registered)
  }
)

it('cancels obsolete previews already queued behind an active operation', async () => {
  let finish!: () => void
  const waiting = new Promise<void>(resolve => {
    finish = resolve
  })
  const load = vi.fn()
  artifacts.loadWorldWasm.mockResolvedValue(
    worldService(async request => {
      if (request.type === 'listChunks') {
        await waiting
        return { domain: 'world', response: { type: 'chunkSummaries', summaries: [] } }
      }
      if (request.type === 'loadChunks') return load()
      return { domain: 'world', response: { type: 'empty' } }
    })
  )
  const active = dispatch(service({ type: 'listChunks', sessionId: 'world-1', dimension: null }))
  const obsolete = dispatch(
    service({
      type: 'loadChunks',
      sessionId: 'world-1',
      request: { generation: 1, chunks: [[0, 0]], dimension: null }
    })
  )
  const cancelled = dispatch(
    service({ type: 'cancelChunkLoads', sessionId: 'world-1', generation: 2 })
  )
  finish()
  await Promise.all([active, cancelled])
  expect((await obsolete)[0]).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(load).not.toHaveBeenCalled()
})

it('decodes region meshes in the worker and transfers each owned output buffer once', async () => {
  artifacts.loadWorldWasm.mockResolvedValue(worldService(() => meshes([1, 2])))
  const shared = new ArrayBuffer(32)
  const picks = new Uint32Array([3, 4])
  const regions = [
    {
      mesh: {
        positions: new Int16Array(shared),
        normals: new Int8Array(shared),
        uvs: new Uint16Array(shared),
        indices: new Uint32Array(shared),
        colors: new Uint8Array(shared),
        pickColumns: [{ packedPicks: picks }]
      }
    }
  ]
  decode.regions.mockReturnValue(regions)
  const [reply, options] = await dispatch(
    load(
      {
        type: 'loadRegions',
        sessionId: 'world-1',
        request: {
          regions: [[0, 0]],
          partitioned: true,
          sections: [],
          generation: 0,
          dimension: null
        }
      },
      'worldRegions'
    )
  )
  expect(reply.result).toBe(regions)
  expect([...decode.regions.mock.calls[0]![0]]).toEqual([1, 2])
  expect(options.transfer).toEqual([shared, picks.buffer])
})

it('rejects non-world service requests before loading the world artifact', async () => {
  const [reply] = await dispatch(
    frameCall({ domain: 'language', request: { type: 'parseJsonc', source: '{}' } } as Request)
  )
  expect(reply).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
  expect(artifacts.loadWorldWasm).not.toHaveBeenCalled()
})
