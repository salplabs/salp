import { afterEach, expect, it, vi } from 'vite-plus/test'
import { HostFailure } from './protocol'

const ports = vi.hoisted(() => ({ invoke: vi.fn(), ensure: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'tauri' }))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: ports.ensure }))
import { MAX_WORLD_EDITS_PER_REQUEST } from '@salpland/protocol'
import { openWorldSession } from './worldPreview'
import { MAX_WORLD_CHUNKS_PER_REQUEST } from '@salpland/protocol'

afterEach(() => vi.resetAllMocks())

function worldRequestType(args: { request?: { request?: { type?: string } } }) {
  return args.request?.request?.type
}

async function open() {
  ports.invoke.mockImplementation(
    async (command: string, args: { request?: { request?: { type?: string } } }) => {
      if (command !== 'salp_dispatch') throw new Error(command)
      if (worldRequestType(args) === 'openSession') {
        return {
          domain: 'world',
          response: {
            type: 'sessionOpened',
            sessionId: 'native-world',
            name: 'World',
            metadata: {}
          }
        }
      }
      return { domain: 'world', response: { type: 'empty' } }
    }
  )
  return openWorldSession('/tmp/project', 'world')
}

it('waits for accepted save work and returns one canonical close promise', async () => {
  const session = await open()
  const { promise: gate, resolve: finish } = Promise.withResolvers<number>()
  ports.invoke.mockImplementation(
    async (command: string, args: { request?: { request?: { type?: string } } }) => {
      if (command !== 'salp_dispatch') throw new Error(command)
      const type = worldRequestType(args)
      if (type === 'saveSession') {
        const revision = await gate
        return { domain: 'world', response: { type: 'saved', revision } }
      }
      if (type === 'closeSession') return { domain: 'world', response: { type: 'empty' } }
      return { domain: 'world', response: { type: 'empty' } }
    }
  )
  const save = session.save()
  await vi.waitFor(() =>
    expect(
      ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'saveSession')
    ).toBe(true)
  )
  const close = session.close()
  expect(session.close()).toBe(close)
  await Promise.resolve()
  expect(
    ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'closeSession')
  ).toBe(false)
  await expect(session.applyEdits([])).rejects.toMatchObject({ code: 'closed' })
  finish(1)
  await save
  await close
  expect(
    ports.invoke.mock.calls.filter(([, args]) => worldRequestType(args) === 'closeSession')
  ).toHaveLength(1)
})

it('requires the world capability and preserves typed close failures', async () => {
  const session = await open()
  expect(ports.ensure).toHaveBeenCalledWith(['world'])
  ports.invoke.mockRejectedValue({
    code: 'permission-denied',
    message: 'denied',
    paths: ['world/db'],
    causes: ['host']
  })
  const close = session.close()
  await expect(close).rejects.toBeInstanceOf(HostFailure)
  await expect(session.close()).rejects.toMatchObject({
    code: 'permission-denied',
    paths: ['world/db']
  })
})

it('drains hidden cancellation acknowledgements and preserves cancellation plus close failure', async () => {
  const session = await open()
  const { promise: gate, reject: fail } = Promise.withResolvers<void>()
  ports.invoke.mockImplementation(
    async (command: string, args: { request?: { request?: { type?: string } } }) => {
      if (command !== 'salp_dispatch') throw new Error(command)
      const type = worldRequestType(args)
      if (type === 'cancelChunkLoads') return gate
      if (type === 'closeSession')
        throw { code: 'internal', message: 'close failed', paths: [], causes: [] }
      return { domain: 'world', response: { type: 'empty' } }
    }
  )
  session.cancelLoadsBefore(2)
  const close = session.close()
  await vi.waitFor(() =>
    expect(
      ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'cancelChunkLoads')
    ).toBe(true)
  )
  expect(
    ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'closeSession')
  ).toBe(false)
  fail({ code: 'permission-denied', message: 'cancel failed', paths: ['world'], causes: [] })
  await expect(close).rejects.toMatchObject({
    errors: [
      expect.objectContaining({ code: 'permission-denied', message: 'cancel failed' }),
      expect.objectContaining({ message: 'close failed' })
    ]
  })
})

it('still releases the host after an accepted operation fails', async () => {
  const session = await open()
  const { promise: gate, reject: fail } = Promise.withResolvers<number>()
  ports.invoke.mockImplementation(
    async (command: string, args: { request?: { request?: { type?: string } } }) => {
      if (command !== 'salp_dispatch') throw new Error(command)
      const type = worldRequestType(args)
      if (type === 'saveSession') return gate
      if (type === 'closeSession') return { domain: 'world', response: { type: 'empty' } }
      return { domain: 'world', response: { type: 'empty' } }
    }
  )
  const save = session.save()
  const rejected = expect(save).rejects.toMatchObject({ code: 'commit-failed' })
  const close = session.close()
  await vi.waitFor(() =>
    expect(
      ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'saveSession')
    ).toBe(true)
  )
  fail({ code: 'commit-failed', message: 'save failed', paths: [], causes: [] })
  await rejected
  await close
  expect(
    ports.invoke.mock.calls.filter(([, args]) => worldRequestType(args) === 'closeSession')
  ).toHaveLength(1)
})

it('rejects an invalid dimension before dispatching a world edit', async () => {
  const session = await open()
  await expect(
    session.applyEdits([{ x: 0, y: 0, z: 0, erase: true }], 'typo')
  ).rejects.toMatchObject({ code: 'invalid-input' })
  expect(ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'applyEdits')).toBe(
    false
  )
  await session.close()
})

it('preserves invalid-input for oversized batches rejected before native dispatch', async () => {
  const session = await open()
  const chunks: Array<[number, number]> = Array.from(
    { length: MAX_WORLD_CHUNKS_PER_REQUEST + 1 },
    () => [0, 0]
  )
  const edits = Array.from({ length: MAX_WORLD_EDITS_PER_REQUEST + 1 }, () => ({
    x: 0,
    y: 0,
    z: 0,
    erase: true
  }))
  await expect(session.loadChunks(chunks)).rejects.toMatchObject({ code: 'invalid-input' })
  await expect(session.applyEdits(edits)).rejects.toMatchObject({ code: 'invalid-input' })
  expect(ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'loadChunks')).toBe(
    false
  )
  expect(ports.invoke.mock.calls.some(([, args]) => worldRequestType(args) === 'applyEdits')).toBe(
    false
  )
  await session.close()
})

it('sends generated occupancy and preview batch envelopes and preserves host rejections', async () => {
  const session = await open()
  const failure = { code: 'invalid-input', message: 'invalid world request', paths: [], causes: [] }
  ports.invoke.mockRejectedValue(failure)
  await expect(session.listRegionOccupancy(-2, 3, 17, '-7')).rejects.toMatchObject(failure)
  expect(ports.invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'world',
        request: {
          type: 'listRegionOccupancy',
          sessionId: 'native-world',
          request: { centerX: -2, centerZ: 3, radius: 17, dimension: -7 }
        }
      }
    },
    undefined
  )
  await expect(session.loadChunks([[-1, 2]], '-7', 3)).rejects.toMatchObject(failure)
  expect(ports.invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'world',
        request: {
          type: 'loadChunks',
          sessionId: 'native-world',
          request: { chunks: [[-1, 2]], dimension: -7, generation: 3 }
        }
      }
    },
    undefined
  )
  await expect(
    session.loadRegions([[3, -4]], undefined, 4, { partitioned: true, sections: [[3, -2, -4]] })
  ).rejects.toMatchObject(failure)
  expect(ports.invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'world',
        request: {
          type: 'loadRegions',
          sessionId: 'native-world',
          request: {
            regions: [[3, -4]],
            dimension: null,
            generation: 4,
            partitioned: true,
            sections: [[3, -2, -4]]
          }
        }
      }
    },
    undefined
  )
  ports.invoke.mockResolvedValue({ domain: 'world', response: { type: 'empty' } })
  await session.close()
})
