import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { Request } from '@salplabs/protocol'
import type { WorkerRpc } from './workerRpc'
import { createWorkerServiceClient, type ServiceWorkerRequest } from './workerServiceTransport'

afterEach(() => {
  vi.unstubAllGlobals()
})

function fakeRpc() {
  const posted: ServiceWorkerRequest[] = []
  const rpc = {
    closed: false,
    request: (call: ServiceWorkerRequest) => {
      posted.push(call)
      return new Promise(() => {})
    }
  } as unknown as WorkerRpc
  return { rpc, posted }
}

const rooted = { domain: 'search', request: { type: 'search', rootPath: '' } } as unknown as Request
const rootless = {
  domain: 'language',
  request: { type: 'parseJsonc', text: '{}' }
} as unknown as Request

it('posts in call order while an OPFS root resolves, then synchronously again', async () => {
  const project = { name: 'demo' } as FileSystemDirectoryHandle
  let resolve!: (path: string[]) => void
  const opfs = { resolve: () => new Promise<string[]>(done => (resolve = done)) }
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => opfs } })
  const { rpc, posted } = fakeRpc()
  const client = createWorkerServiceClient(rpc, project)

  void client.transport.invoke(rooted)
  void client.transport.invoke(rootless)
  // A second client on the same worker queues too (languageService makes one per call).
  void createWorkerServiceClient(rpc).transport.invoke(rootless)
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
  expect(posted).toEqual([])

  resolve(['projects', 'demo'])
  await vi.waitFor(() => expect(posted).toHaveLength(3))
  expect(posted.map(call => call.type)).toEqual(['search', 'parseJsonc', 'parseJsonc'])
  expect(posted[0]).toMatchObject({ root: { opfsPath: ['projects', 'demo'] } })

  void client.transport.invoke(rooted)
  expect(posted).toHaveLength(4)
  expect(posted[3]).toMatchObject({ root: { opfsPath: ['projects', 'demo'] } })
})

it('posts synchronously where there is no OPFS', () => {
  vi.stubGlobal('navigator', {})
  const project = { name: 'picked' } as FileSystemDirectoryHandle
  const { rpc, posted } = fakeRpc()
  void createWorkerServiceClient(rpc, project).transport.invoke(rooted)
  expect(posted).toHaveLength(1)
  expect(posted[0]!.root).toBe(project)
})

it('skips an aborted call waiting behind a root and posts the next call in order', async () => {
  const directory = Promise.withResolvers<string[]>()
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => ({ resolve: () => directory.promise }) }
  })
  const { rpc, posted } = fakeRpc()
  const client = createWorkerServiceClient(rpc, {} as FileSystemDirectoryHandle)
  const controller = new AbortController()
  void client.transport.invoke(rooted)
  const skipped = client.transport.invoke(rootless, controller.signal)
  void client.transport.invoke(rooted)
  controller.abort()
  const rejected = skipped.catch(error => error)
  directory.resolve(['projects', 'demo'])
  await vi.waitFor(() => expect(posted.map(call => call.type)).toEqual(['search', 'search']), {
    timeout: 500
  })
  expect(await rejected).toBe(controller.signal.reason)
})
