import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { isBedrockDataMessage } from './bedrockDataShare'
import {
  languageExport,
  languageImportMcaddon,
  statelessLanguageService,
  languageService,
  resetLanguageOpsWorker
} from './languageOps'
import { openMcstructureSession } from './mcstructure'
import { createProjectSearch } from './projectSearch'
import { searchMatchesFromColumns } from './searchMatchColumns'
import { decodeFrame, encodeFrame, type Request } from '@salplabs/protocol'
import { ownedBuffer } from './serviceFrames'
import type { ServiceWorkerRequest } from './workerServiceTransport'

async function languageParseJsonc(source: string) {
  return (
    await statelessLanguageService().request({
      domain: 'language',
      request: { type: 'parseJsonc', source }
    })
  ).buffer
}

// Fake workers answer every message; the share has its own tests.
vi.mock('./wasmModuleShare', () => ({ shareWorkspaceWasmWithWorker: vi.fn() }))

vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'web' }))
vi.mock('./structureSceneBinary', () => ({
  decodeStructureSceneSnapshot: () => ({
    generation: 0,
    size: { x: 1, y: 1, z: 1 },
    palette: [],
    primary: { kind: 'u8', data: new Uint8Array(1) },
    secondary: { kind: 'u8', data: new Uint8Array(1) },
    regions: []
  }),
  decodeStructureScenePatch: () => ({
    generation: 1,
    voxels: { index: new Uint32Array(), primary: new Int32Array(), secondary: new Int32Array() },
    regions: []
  })
}))
type Call = ServiceWorkerRequest & { id: number }
const operation = (call?: Call) => (call?.kind === 'frame' ? call.type : call?.kind)
/** The canonical request a frame call carries. */
const requestOf = (call: Call) => {
  if (call.kind !== 'frame') throw new Error('Expected a frame call')
  return decodeFrame<Request>(new Uint8Array(call.frame))
}
class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage?: (event: MessageEvent) => void
  onerror?: (event: ErrorEvent) => void
  onmessageerror?: (event: MessageEvent) => void
  terminate = vi.fn()
  requests: Call[] = []
  hold = false
  constructor() {
    FakeWorker.instances.push(this)
  }
  postMessage(call: Call) {
    if (isBedrockDataMessage(call)) return
    this.requests.push(call)
    if (this.hold) return
    let result: unknown
    {
      const type = operation(call)
      const response =
        type === 'openStructureSession'
          ? { type: 'structureSession', sessionId: 'reused', scene: new Uint8Array() }
          : type === 'applyStructureSessionEdits'
            ? { type: 'structureScene', scene: new Uint8Array() }
            : type === 'openSession'
              ? { type: 'sessionOpened', sessionId: 'reused' }
              : type === 'parseJsonc'
                ? { type: 'jsonBuffer', buffer: 'ok' }
                : type === 'searchSession'
                  ? {
                      type: 'matches',
                      matches: {
                        paths: [],
                        pathIndex: [],
                        line: [],
                        column: [],
                        endColumn: [],
                        preview: [],
                        previewStartColumn: [],
                        previewTruncatedEnd: []
                      }
                    }
                  : { type: 'empty' }
      result = { domain: call.domain, response }
    }
    queueMicrotask(() => this.reply(call.id, result))
  }
  /** Answer a frame call with a plain response, framed as WASM would. */
  reply(id: number, response: unknown) {
    this.onmessage?.({
      data: { id, ok: true, result: ownedBuffer(encodeFrame(response)) }
    } as MessageEvent)
  }
  crash() {
    this.onerror?.({ message: 'crashed' } as ErrorEvent)
  }
}
beforeEach(() => {
  FakeWorker.instances = []
  vi.stubGlobal('Worker', FakeWorker)
})
afterEach(() => {
  resetLanguageOpsWorker()
  vi.unstubAllGlobals()
})

it('keeps structure sessions bound to their worker after remote IDs are reused', async () => {
  const old = await openMcstructureSession(new Uint8Array())
  FakeWorker.instances[0]!.crash()
  const current = await openMcstructureSession(new Uint8Array())
  await expect(old.applyEdits([])).rejects.toThrow('crashed')
  await old.close()
  await current.applyEdits([])
  const requests = FakeWorker.instances[1]!.requests.map(operation)
  expect(requests.filter(type => type === 'applyStructureSessionEdits')).toHaveLength(1)
  expect(requests).not.toContain('closeStructureSession')
  await current.close()
})

it('invalidates a structure immediately when close is admitted', async () => {
  const session = await openMcstructureSession(new Uint8Array())
  const active = FakeWorker.instances[0]!
  active.hold = true
  const close = session.close()
  await expect(session.applyEdits([])).rejects.toMatchObject({ code: 'closed' })
  await vi.waitFor(() => expect(operation(active.requests.at(-1))).toBe('closeStructureSession'))
  active.reply(active.requests.at(-1)!.id, { domain: 'world', response: { type: 'empty' } })
  await close
})

it('settles pending calls on decode failure and permits a fresh worker', async () => {
  await languageParseJsonc('{}')
  const active = FakeWorker.instances[0]!
  active.hold = true
  const pending = languageParseJsonc('{}')
  const rejected = expect(pending).rejects.toThrow('decode')
  active.onmessageerror?.({} as MessageEvent)
  await rejected
  expect(active.terminate).toHaveBeenCalledOnce()
  await expect(languageParseJsonc('{}')).resolves.toBe('ok')
  expect(FakeWorker.instances).toHaveLength(2)
})

it('ignores late failure events from a replaced worker', async () => {
  await languageParseJsonc('{}')
  const old = FakeWorker.instances[0]!
  old.crash()
  await languageParseJsonc('{}')
  const active = FakeWorker.instances[1]!
  active.hold = true
  const pending = languageParseJsonc('{}')
  old.crash()
  active.reply(active.requests.at(-1)!.id, {
    domain: 'language',
    response: { type: 'jsonBuffer', buffer: 'current' }
  })
  await expect(pending).resolves.toBe('current')
  expect(active.terminate).not.toHaveBeenCalled()
})

it('settles calls even when worker termination fails', async () => {
  await languageParseJsonc('{}')
  const active = FakeWorker.instances[0]!
  active.hold = true
  active.terminate.mockImplementation(() => {
    throw new Error('termination failed')
  })
  const pending = languageParseJsonc('{}')
  const rejected = expect(pending).rejects.toBeInstanceOf(AggregateError)
  expect(() => active.crash()).not.toThrow()
  await rejected
  await expect(languageParseJsonc('{}')).resolves.toBe('ok')
})

it('returns structured search matches and attaches the root to the canonical request', async () => {
  await languageParseJsonc('{}')
  const active = FakeWorker.instances[0]!
  active.hold = true
  const root = {} as FileSystemDirectoryHandle
  const pending = languageService(root).request({
    domain: 'search',
    request: {
      type: 'search',
      rootPath: '',
      overlays: [],
      query: {
        pattern: '😀',
        caseSensitive: false,
        regex: false,
        wholeWord: false,
        includeGlobs: [],
        excludeGlobs: []
      },
      liveRevision: 1
    }
  })
  const call = active.requests.at(-1)!
  expect(call).toMatchObject({
    kind: 'frame',
    domain: 'search',
    type: 'search',
    root,
    rootPath: expect.stringMatching(/^browser-root-/)
  })
  expect(requestOf(call)).toMatchObject({
    domain: 'search',
    request: { type: 'search', rootPath: (call as { rootPath?: string }).rootPath }
  })
  const matches = [{ path: 'BP/😀.json', line: 1, column: 1, endColumn: 3, preview: '😀' }]
  active.reply(call.id, {
    domain: 'search',
    response: {
      type: 'matches',
      matches: {
        paths: ['BP/😀.json'],
        pathIndex: [0],
        line: [1],
        column: [1],
        endColumn: [3],
        preview: ['😀'],
        previewStartColumn: [0],
        previewTruncatedEnd: [false]
      }
    }
  })
  expect(searchMatchesFromColumns((await pending).matches)).toEqual(matches)
})

it('never routes retained search calls or close into a replacement worker', async () => {
  const root = {} as FileSystemDirectoryHandle
  const old = await createProjectSearch({ directoryHandle: root })
  await old.find({ pattern: 'one' })
  FakeWorker.instances[0]!.crash()
  const next = await createProjectSearch({ directoryHandle: root })
  await next.find({ pattern: 'two' })
  await expect(old.find({ pattern: 'late' })).rejects.toThrow('crashed')
  await old.dispose?.()
  const calls = FakeWorker.instances[1]!.requests
  expect(calls.map(operation)).toEqual(['openSession', 'searchSession'])
  expect(calls[1]).not.toHaveProperty('root')
  await next.dispose?.()
})

it('carries archive bytes inline as frame blobs for import and export', async () => {
  await languageParseJsonc('{}')
  const active = FakeWorker.instances[0]!
  active.hold = true
  const root = {} as FileSystemDirectoryHandle
  const exported = languageExport(root, {
    mode: 'debug',
    channel: 'local',
    exportLedger: 'durable'
  })
  const exportCall = active.requests.at(-1)!
  expect(exportCall).toMatchObject({ kind: 'frame', root, domain: 'build', type: 'export' })
  expect(requestOf(exportCall)).toMatchObject({
    domain: 'build',
    request: { type: 'export', mode: 'debug', exportLedger: 'durable' }
  })
  const archives = [{ name: 'Demo.mcaddon', bytes: new Uint8Array([2, 3]) }]
  active.reply(exportCall.id, {
    domain: 'build',
    response: {
      type: 'exported',
      archives,
      format: 'mcaddon',
      stats: {},
      exportLedger: 'advanced'
    }
  })
  await expect(exported).resolves.toEqual({
    archives,
    format: 'mcaddon',
    stats: {},
    exportLedger: 'advanced'
  })
  const imported = languageImportMcaddon(root, new Uint8Array([0, 2, 3, 0]).subarray(1, 3), 'packs')
  const importCall = active.requests.at(-1)!
  expect(requestOf(importCall)).toMatchObject({
    domain: 'fs',
    request: { type: 'importMcaddon', destination: 'packs', bytes: new Uint8Array([2, 3]) }
  })
  active.reply(importCall.id, { domain: 'fs', response: { type: 'paths', paths: ['packs/BP'] } })
  await expect(imported).resolves.toEqual(['packs/BP'])
})

it.each(['mctemplate', 'mcworld'] as const)(
  'builds a fresh %s archive in the worker with the selected world',
  async format => {
    await languageParseJsonc('{}')
    const worker = FakeWorker.instances[0]!
    worker.hold = true
    const root = {} as FileSystemDirectoryHandle
    const exported = languageExport(root, {
      worldPath: 'worlds/demo',
      mode: 'production',
      format
    })
    const call = worker.requests.at(-1)!
    expect(call).toMatchObject({ kind: 'frame', root, domain: 'build', type: 'export' })
    const rootPath = (call as { rootPath?: string }).rootPath
    expect(requestOf(call)).toEqual({
      domain: 'build',
      request: {
        type: 'export',
        path: rootPath,
        worldPath: 'worlds/demo',
        mode: 'production',
        format
      }
    })
    const archives = [{ name: `demo.${format}`, bytes: new Uint8Array([4, 5]) }]
    worker.reply(call.id, {
      domain: 'build',
      response: { type: 'exported', archives, format, stats: {} }
    })
    await expect(exported).resolves.toEqual({ archives, format, stats: {} })
  }
)
