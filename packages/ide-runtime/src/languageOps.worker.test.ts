import { expect, it, vi } from 'vite-plus/test'
import { serviceWorker } from './test/serviceWorker'
import { BEDROCK_DATA_MESSAGE } from './bedrockDataShare'
import { decodeFrame, type Request } from '@salpland/protocol'
import { framedDispatch, frameCall, replyResponse } from './test/serviceFixtures'
import type { ServiceWorkerRequest } from './workerServiceTransport'

const artifacts = vi.hoisted(() => ({
  loadWorkspaceWasm: vi.fn(),
  loadWorldWasm: vi.fn()
}))
vi.mock('./wasmArtifacts', () => artifacts)
const { scope, call } = serviceWorker(() => import('./languageOps.worker'))

function serviceModule(response: unknown) {
  return {
    dispatch: vi.fn(framedDispatch(() => response)),
    registerProjectRoot: vi.fn(),
    unregisterProjectRoot: vi.fn()
  }
}
it('ignores catalog deliveries without loading WASM or replying', async () => {
  scope.onmessage({
    data: { type: BEDROCK_DATA_MESSAGE, buffer: new ArrayBuffer(8) }
  } as MessageEvent)
  await Promise.resolve()
  expect(scope.postMessage).not.toHaveBeenCalled()
  expect(artifacts.loadWorkspaceWasm).not.toHaveBeenCalled()
})

it.each([
  [{ domain: 'language', request: { type: 'parseJsonc', source: '{}' } }, 'loadWorkspaceWasm'],
  [{ domain: 'vanilla', request: { type: 'releases' } }, 'loadWorkspaceWasm'],
  [{ domain: 'storage', request: { type: 'list' } }, 'loadWorkspaceWasm'],
  [
    {
      domain: 'vanilla',
      request: {
        type: 'installArchive',
        fileName: 'bedrock-samples-v1.26.60.5-full.zip',
        contents: new Uint8Array(128 * 1024).fill(255)
      }
    },
    'loadWorkspaceWasm'
  ],
  [
    {
      domain: 'search',
      request: { type: 'planReplace', documents: [], query: {}, replacement: 'x' }
    },
    'loadWorkspaceWasm'
  ],
  [{ domain: 'project', request: { type: 'parseConfig', source: '{}' } }, 'loadWorkspaceWasm'],
  [
    { domain: 'fs', request: { type: 'discoverFiles', rootPath: 'browser-root-1' } },
    'loadWorkspaceWasm'
  ],
  [
    { domain: 'world', request: { type: 'createLevelDat', levelName: 'hello', generator: 'flat' } },
    'loadWorldWasm'
  ]
] as const)(
  'passes the %s frame to WASM and transfers the reply frame unparsed',
  async (request, artifact) => {
    const response = {
      domain: request.domain,
      response: { type: 'fixture', value: '😀', bytes: new Uint8Array([1, 2]) }
    }
    const mod = serviceModule(response)
    artifacts[artifact].mockResolvedValue(mod)
    const sent = frameCall(request as Request)
    const frame = new Uint8Array(sent.frame.slice(0))
    const [reply, options] = await call(sent)
    expect(reply.ok).toBe(true)
    expect(reply.result).toBeInstanceOf(ArrayBuffer)
    expect(options.transfer).toEqual([reply.result])
    expect(replyResponse(reply.result)).toEqual(response)
    expect(mod.dispatch.mock.calls[0]![0]).toEqual(frame)
    expect(Object.values(artifacts).filter(loader => loader.mock.calls.length)).toHaveLength(1)
  }
)

it('rejects unknown transport operations before initializing an artifact', async () => {
  const [reply] = await call({ kind: 'unknown' } as unknown as ServiceWorkerRequest)
  expect(reply).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
  expect(Object.values(artifacts).every(loader => !loader.mock.calls.length)).toBe(true)
})

it('registers roots under the page-assigned path only around their request, including failures', async () => {
  const mod = serviceModule({
    domain: 'search',
    response: { type: 'sessionOpened', sessionId: 'retained' }
  })
  artifacts.loadWorkspaceWasm.mockResolvedValue(mod)
  const request = {
    domain: 'search',
    request: { type: 'openSession', rootPath: 'browser-root-7' }
  } as const
  const [reply] = await call({
    ...frameCall(request),
    root: {} as FileSystemDirectoryHandle,
    rootPath: 'browser-root-7'
  })
  expect(replyResponse(reply.result).response).toMatchObject({ sessionId: 'retained' })
  expect(mod.registerProjectRoot).toHaveBeenCalledWith('browser-root-7', expect.anything())
  expect(decodeFrame(mod.dispatch.mock.calls[0]![0])).toEqual(request)
  expect(mod.unregisterProjectRoot).toHaveBeenCalledWith('browser-root-7')
  const failure = {
    code: 'permission-denied',
    message: 'denied',
    paths: ['BP/a.json'],
    causes: ['read']
  }
  mod.dispatch.mockRejectedValueOnce(failure)
  expect(
    (
      await call({
        ...frameCall(request),
        root: {} as FileSystemDirectoryHandle,
        rootPath: 'browser-root-7'
      })
    )[0]
  ).toMatchObject({ ok: false, error: failure })
  expect(mod.unregisterProjectRoot).toHaveBeenCalledTimes(2)
})

it.each(['unknown', 'toString'])(
  'rejects an invalid generated operation %s before loading WASM',
  async type => {
    const [reply] = await call(
      frameCall({ domain: 'language', request: { type } } as unknown as Request)
    )
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(Object.values(artifacts).every(loader => !loader.mock.calls.length)).toBe(true)
  }
)
