import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { isBedrockDataMessage } from './bedrockDataShare'
import { decodeFrame, encodeFrame, STORAGE_AREAS, type Request } from '@salplabs/protocol'
import { LspConnection } from '@salplabs/pegea-lsp'
import { runLanguageQuery } from './languageQueries'
import {
  removeStorage,
  requestVanillaFile,
  requestVanillaInstallArchive,
  type VanillaVersion
} from './vanilla'
import { serveEditorPort } from './lspPort'
import { TestMessageChannel } from './test/messageChannel'
import { LanguageServerReleaseError } from './languageServer'
import { openWebLanguageServer, startPrebootWebLanguageServer } from './webLsp'

// Fake workers answer every message; the share has its own tests.
vi.mock('./wasmModuleShare', () => ({
  shareWorkspaceWasmWithWorker: vi.fn(),
  workspaceModuleOffered: Promise.resolve()
}))

class CloneFailingWorker {
  static instances: CloneFailingWorker[] = []
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onmessageerror: ((event: MessageEvent) => void) | null = null
  terminated = false

  constructor() {
    CloneFailingWorker.instances.push(this)
  }

  postMessage(message: unknown): void {
    if (isBedrockDataMessage(message)) return
    if ((message as { handle?: unknown }).handle) {
      const error = new Error('The object can not be cloned.')
      Object.defineProperty(error, 'name', { value: 'DataCloneError' })
      throw error
    }
  }

  terminate(): void {
    this.terminated = true
  }
}

type WorkerRequest =
  | { id: number; kind: 'open'; rootPath: string; rootUri: string; port: MessagePort }
  | { id: number; kind: 'frame'; domain: string; type: string; frame: ArrayBuffer }

/** Fake language worker answering the forwarder protocol with a scripted service. */
class ServiceWorker {
  static instances: ServiceWorker[] = []
  /** Request types the fake never answers. */
  static silent = new Set<string>()
  /** While it is set, the thread computes and answers nothing until it resolves. */
  static busy: PromiseWithResolvers<void> | null = null
  /** Responses handed out by successive `awaitMessages` requests. */
  static backgroundMessages: string[][] = []
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: ((event: MessageEvent) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  requests: string[] = []
  terminated = false

  constructor() {
    ServiceWorker.instances.push(this)
  }

  postMessage(message: unknown): void {
    if (isBedrockDataMessage(message)) return
    const request = (message as { request: WorkerRequest }).request
    const type = request.kind === 'frame' ? request.type : request.kind
    this.requests.push(type)
    if (ServiceWorker.silent.has(type)) return
    void (ServiceWorker.busy?.promise ?? Promise.resolve()).then(() => {
      const response = this.respond(type)
      if (request.kind === 'open')
        serveEditorPort(request.port, 'web-1', async bytes => {
          const { type } = decodeFrame<Request>(bytes).request
          this.requests.push(type)
          await ServiceWorker.busy?.promise
          if (ServiceWorker.silent.has(type)) return new Promise(() => {})
          return encodeFrame(this.respond(type))
        })
      // The worker transfers WASM reply frames unparsed.
      const frame = encodeFrame(response).buffer
      const result =
        request.kind === 'frame'
          ? frame
          : { sessionId: 'web-1', rootUri: 'file:///salp/workspace/worker-test', frame }
      this.onmessage?.({ data: { id: request.id, ok: true, result } } as MessageEvent)
    })
  }

  respond(type: string): unknown {
    const language = (response: Record<string, unknown>) => ({ domain: 'language', response })
    switch (type) {
      case 'open':
        return language({
          type: 'messages',
          messages: [
            { jsonrpc: '2.0', id: 0, result: { capabilities: { hoverProvider: true } } },
            { jsonrpc: '2.0', method: 'salp/languages' }
          ].map(message => new TextEncoder().encode(JSON.stringify(message))),
          pending: false
        })
      case 'openSession':
        return language({
          type: 'sessionOpened',
          sessionId: 'web-1',
          rootUri: 'file:///salp/workspace/worker-test'
        })
      case 'sendMessages':
        return language({
          type: 'messages',
          messages: [],
          pending: ServiceWorker.backgroundMessages.length > 0
        })
      case 'awaitMessages': {
        const messages = ServiceWorker.backgroundMessages.shift() ?? []
        return language({
          type: 'messages',
          messages: messages.map(message => new TextEncoder().encode(message)),
          pending: ServiceWorker.backgroundMessages.length > 0
        })
      }
      case 'applyWorkspaceFileChange':
      case 'applyWorkspaceFileChanges':
        return language({ type: 'messages', messages: [], pending: false })
      default:
        return language({ type: 'empty' })
    }
  }

  terminate(): void {
    this.terminated = true
  }
}

const open = (
  projectId: string,
  onConnectionError?: (error: Error) => void,
  onBusy?: (isBusy: boolean) => void
) =>
  openWebLanguageServer({
    projectId,
    directoryHandle: {} as FileSystemDirectoryHandle,
    onConnectionError,
    onBusy
  })

beforeEach(() => {
  CloneFailingWorker.instances = []
  ServiceWorker.instances = []
  ServiceWorker.silent = new Set()
  ServiceWorker.busy = null
  ServiceWorker.backgroundMessages = []
  vi.clearAllMocks()
  vi.stubGlobal('Worker', ServiceWorker)
  vi.stubGlobal('MessageChannel', TestMessageChannel)
})

describe('web language server', () => {
  it('reports decoding failure even when termination fails, without throwing from the event', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onConnectionError = vi.fn()
    try {
      const connection = await open('decode-failure', onConnectionError)
      await connection.ready
      const worker = ServiceWorker.instances[0]!
      const terminate = vi.spyOn(worker, 'terminate').mockImplementation(() => {
        throw new Error('termination failed')
      })
      expect(() => worker.onmessageerror?.({} as MessageEvent)).not.toThrow()
      expect(onConnectionError).toHaveBeenCalledOnce()
      expect(onConnectionError.mock.calls[0]![0]).toBeInstanceOf(AggregateError)
      await expect(
        connection.applyWorkspaceFileChange({ path: 'a', source: '{}' })
      ).rejects.toBeInstanceOf(AggregateError)
      await expect(connection.dispose()).rejects.toThrow('termination failed')
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('returns one awaitable close promise and releases once after acknowledgement', async () => {
    const connection = await open('await-close')
    await connection.ready
    const worker = ServiceWorker.instances[0]!
    await vi.waitFor(() => expect(worker.requests).toContain('awaitMessages'))
    const terminate = vi.spyOn(worker, 'terminate')
    const close = connection.dispose()
    expect(connection.dispose()).toBe(close)
    expect(terminate).not.toHaveBeenCalled()
    await close
    expect(terminate).toHaveBeenCalledOnce()
    expect(worker.requests).toEqual([
      'open',
      'awaitWorkspaceSeed',
      'awaitMessages',
      'disposeSession'
    ])
  })

  it('sends one message until the server is initialized, and keeps what it said meanwhile', async () => {
    const connection = await open('one-round-trip')
    const worker = ServiceWorker.instances[0]!
    // Reading the index is not part of the handshake.
    expect(worker.requests.slice(0, 2)).toEqual(['open', 'awaitWorkspaceSeed'])
    expect(worker.requests).not.toContain('sendMessages')
    const received = vi.fn()
    const client = new LspConnection({
      rootUri: connection.rootUri,
      onNotification: received
    })
    await client.connect(connection)
    expect(client.capabilities).toEqual({ hoverProvider: true })
    expect(received).toHaveBeenCalledExactlyOnceWith('salp/languages', undefined)
    await vi.waitFor(() => expect(worker.requests).toContain('sendMessages'))
    expect(worker.requests.filter(type => type === 'open')).toHaveLength(1)
    client.disconnect()
    await connection.dispose()
  })

  it('starts the worker before the folder is known, and stops it if there is none', async () => {
    const folder = Promise.withResolvers<FileSystemDirectoryHandle | null>()
    startPrebootWebLanguageServer('early', folder.promise)
    const worker = ServiceWorker.instances[0]!
    expect(worker.requests).toEqual([])
    folder.resolve({} as FileSystemDirectoryHandle)
    const connection = await open('early')
    expect(ServiceWorker.instances).toHaveLength(1)
    await connection.dispose()

    startPrebootWebLanguageServer('gone', Promise.resolve(null))
    await vi.waitFor(() => expect(ServiceWorker.instances[1]?.terminated).toBe(true))
    expect(ServiceWorker.instances[1]!.requests).toEqual([])
  })

  describe('a worker that never answers', () => {
    const directoryHandle = {} as FileSystemDirectoryHandle
    const openUntil = (projectId: string, signal: AbortSignal) =>
      openWebLanguageServer({ projectId, directoryHandle, signal })

    beforeEach(() => {
      ServiceWorker.silent = new Set(['open'])
    })

    it('ends with its opening, so that the next one can start', async () => {
      const superseded = new AbortController()
      const opening = openUntil('silent', superseded.signal)
      const worker = ServiceWorker.instances[0]!
      await vi.waitFor(() => expect(worker.requests).toEqual(['open']))
      const settled = expect(opening).rejects.toMatchObject({ code: 'closed' })
      superseded.abort()
      expect(worker.terminated).toBe(true)
      await settled

      ServiceWorker.silent.clear()
      const later = new AbortController()
      const next = await openUntil('silent', later.signal)
      // From here on, `dispose` ends it.
      later.abort()
      expect(ServiceWorker.instances[1]!.terminated).toBe(false)
      await next.dispose()
    })

    it('says so if it can not be ended', async () => {
      const superseded = new AbortController()
      const opening = openUntil('immortal', superseded.signal)
      const worker = ServiceWorker.instances[0]!
      await vi.waitFor(() => expect(worker.requests).toEqual(['open']))
      vi.spyOn(worker, 'terminate').mockImplementation(() => {
        throw new Error('termination failed')
      })
      superseded.abort()
      await expect(opening).rejects.toBeInstanceOf(LanguageServerReleaseError)
    })

    it('ends with the opening that claimed it', async () => {
      startPrebootWebLanguageServer('claimed', Promise.resolve(directoryHandle))
      const superseded = new AbortController()
      const opening = openUntil('claimed', superseded.signal)
      const settled = expect(opening).rejects.toMatchObject({ code: 'closed' })
      const worker = ServiceWorker.instances[0]!
      await vi.waitFor(() => expect(worker.requests).toEqual(['open']))
      superseded.abort()
      await settled
      expect(worker.terminated).toBe(true)
      expect(ServiceWorker.instances).toHaveLength(1)
    })

    it('ends when another project opens instead', async () => {
      startPrebootWebLanguageServer('remembered', Promise.resolve(directoryHandle))
      const worker = ServiceWorker.instances[0]!
      await vi.waitFor(() => expect(worker.requests).toEqual(['open']))
      ServiceWorker.silent.clear()
      const connection = await open('other')
      expect(worker.terminated).toBe(true)
      await connection.dispose()
    })

    it('ends when nobody claims it, also while the folder is unknown', async () => {
      vi.useFakeTimers()
      try {
        startPrebootWebLanguageServer('unclaimed', new Promise(() => {}))
        await vi.advanceTimersByTimeAsync(14_999)
        expect(ServiceWorker.instances[0]!.terminated).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(ServiceWorker.instances[0]!.terminated).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('rejects when the worker cannot clone a directory handle instead of loading main-thread WASM', async () => {
    vi.stubGlobal('Worker', CloneFailingWorker)
    await expect(open('opfs-test')).rejects.toThrow(/Worker-cloneable|banned/)
    expect(CloneFailingWorker.instances[0]?.terminated).toBe(true)
  })

  it('delivers background diagnostics through awaited messages, then stops waiting', async () => {
    const diagnostics = '{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics"}'
    const connection = await open('deferred-worker-test')
    await connection.ready
    const received = vi.fn()
    connection.subscribe(received)
    ServiceWorker.backgroundMessages = [[], [diagnostics]]
    connection.send('{"jsonrpc":"2.0","method":"textDocument/didChange"}', {
      method: 'textDocument/didChange'
    })
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(JSON.parse(diagnostics)))
    const worker = ServiceWorker.instances[0]!
    const waits = worker.requests.filter(type => type === 'awaitMessages').length
    await connection.dispose()
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(worker.requests.filter(type => type === 'awaitMessages')).toHaveLength(waits)
  })

  it('pulls background messages without an idle turn while foreground changes and disposal keep running', async () => {
    const connection = await open('outstanding-background')
    await connection.waitForDiagnostics()
    const request = vi.fn(() => 42)
    vi.stubGlobal('requestIdleCallback', request)
    try {
      const worker = ServiceWorker.instances[0]!
      const pulls = () => worker.requests.filter(type => type === 'awaitMessages').length
      const initialPulls = pulls()
      // The host holds this pull until it has messages.
      ServiceWorker.silent = new Set(['awaitMessages'])
      ServiceWorker.backgroundMessages = [
        ['{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics"}']
      ]
      connection.send('{"jsonrpc":"2.0","method":"textDocument/didChange"}', {
        method: 'textDocument/didChange'
      })
      await vi.waitFor(() => expect(pulls()).toBe(initialPulls + 1))
      expect(request).not.toHaveBeenCalled()
      await connection.applyWorkspaceFileChange({ path: 'BP/new.json', source: '{}' })
      expect(worker.requests).toContain('applyWorkspaceFileChange')
      await connection.applyWorkspaceFileChanges!([{ path: 'BP/bulk.json', source: '{}' }])
      expect(worker.requests.filter(type => type === 'applyWorkspaceFileChanges')).toHaveLength(1)
      await connection.dispose()
      expect(worker.terminated).toBe(true)
      expect(pulls()).toBe(initialPulls + 1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  const version: VanillaVersion = {
    edition: 'stable',
    version: '1.26.60.5',
    revision: 'a'.repeat(40)
  }

  it('releases reads that wait for an archive install on disposal', async () => {
    vi.useFakeTimers()
    try {
      ServiceWorker.silent.add('installArchive')
      const connection = await open('stalled-archive')
      await connection.ready
      const install = requestVanillaInstallArchive('samples.zip', new Uint8Array())
      await vi.advanceTimersByTimeAsync(0)
      const file = requestVanillaFile(version, 'behavior_pack/test.json')
      const settled = Promise.allSettled([install, file])
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(17_000)
      expect(ServiceWorker.instances[0]!.terminated).toBe(false)
      expect(ServiceWorker.instances[0]!.requests).not.toContain('file')
      await connection.dispose()
      expect(ServiceWorker.instances[0]!.terminated).toBe(true)
      expect(await settled).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }])
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('keeps progress and edits responsive during a slow archive install', async () => {
    vi.useFakeTimers()
    const worker = new ServiceWorker()
    const scope = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage: (data: unknown) => worker.onmessage?.({ data } as MessageEvent)
    }
    vi.stubGlobal('self', scope)
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          return worker
        }
      }
    )
    worker.postMessage = data => scope.onmessage!({ data } as MessageEvent)
    // Keep the real worker queue. Only the WASM dispatch is simulated.
    const started = Promise.withResolvers<void>()
    let installing = false
    const dispatched: string[] = []
    let finish = Promise.withResolvers<void>()
    vi.doMock('./wasmArtifacts', () => ({
      loadWorkspaceWasm: async () => ({
        registerProjectRoot: vi.fn(),
        async dispatch(bytes: Uint8Array) {
          const { request } = decodeFrame<Request>(bytes)
          dispatched.push(request.type)
          if (request.type === 'installArchive') {
            installing = true
            started.resolve()
            try {
              await finish.promise
            } finally {
              installing = false
            }
            return encodeFrame({ domain: 'vanilla', response: { type: 'catalog' } })
          }
          if (request.type === 'query') {
            if ('vanilla' in request.query && request.query.vanilla && installing)
              await finish.promise
            return encodeFrame({
              domain: 'language',
              response: { type: 'queryResult', result: { type: request.query.type, materials: [] } }
            })
          }
          if (request.type === 'remove') {
            if (installing) await finish.promise
            return encodeFrame({ domain: 'storage', response: { type: 'empty' } })
          }
          if (request.type === 'file') {
            // A cold read waits for the service's download lock.
            if (installing) await finish.promise
            return encodeFrame({
              domain: 'vanilla',
              response: { type: 'file', bytes: new Uint8Array([42]) }
            })
          }
          if (request.type === 'progress')
            return encodeFrame({
              domain: 'vanilla',
              response: { type: 'progress', progress: { phase: 'unpack' } }
            })
          const isOpening = request.type === 'sendMessages' && dispatched.length === 2
          return encodeFrame(worker.respond(isOpening ? 'open' : request.type))
        }
      })
    }))
    try {
      await import('./lspWorker')
      const onConnectionError = vi.fn()
      const connection = await open('slow-archive', onConnectionError)
      await connection.ready
      const progress = vi.fn()
      const install = requestVanillaInstallArchive('samples.zip', new Uint8Array(), progress)
      await started.promise
      const waiting = connection.query(
        { type: 'worldBlocks', vanilla: version },
        new AbortController().signal
      )
      await vi.advanceTimersByTimeAsync(0)
      const removal = removeStorage(`${STORAGE_AREAS.vanilla.path}:stable_1.26.60`)
      const file = requestVanillaFile(version, 'behavior_pack/test.json')
      const controller = new AbortController()
      const cancelled = expect(
        runLanguageQuery(
          connection,
          { type: 'worldBlocks', vanilla: version },
          'worldBlocks',
          controller.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()
      await cancelled
      const materials = vi.fn()
      const query = connection.query({ type: 'materials' }).then(materials)
      const edited = vi.fn()
      const edit = connection
        .applyWorkspaceFileChange({ path: 'BP/edit.json', source: '{}' })
        .then(edited)
      await vi.advanceTimersByTimeAsync(200)
      expect(edited).toHaveBeenCalledOnce()
      expect(materials).toHaveBeenCalledOnce()
      expect(dispatched).not.toContain('file')
      expect(dispatched).not.toContain('remove')
      await vi.advanceTimersByTimeAsync(16_800)
      finish.resolve()
      await Promise.all([install, edit, query, waiting, removal])
      expect(dispatched).toContain('remove')
      expect(await file).toEqual(new Uint8Array([42]))
      expect(dispatched.filter(type => type === 'query' || type === 'remove')).toEqual([
        'query',
        'query',
        'remove'
      ])

      finish = Promise.withResolvers<void>()
      const failed = expect(
        requestVanillaInstallArchive('bad.zip', new Uint8Array())
      ).rejects.toThrow('bad archive')
      await vi.advanceTimersByTimeAsync(0)
      const retry = requestVanillaFile(version, 'behavior_pack/test.json')
      await vi.advanceTimersByTimeAsync(0)
      expect(dispatched.filter(type => type === 'file')).toHaveLength(1)
      finish.reject(new Error('bad archive'))
      await failed
      expect(await retry).toEqual(new Uint8Array([42]))
      expect(progress).toHaveBeenCalledWith({ phase: 'unpack' })
      expect(worker.terminated).toBe(false)
      expect(onConnectionError).not.toHaveBeenCalled()
      await connection.dispose()
    } finally {
      vi.doUnmock('./wasmArtifacts')
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('finishes a stalled shutdown by terminating the old worker before its replacement opens', async () => {
    vi.useFakeTimers()
    try {
      ServiceWorker.silent = new Set([
        'disposeSession',
        'awaitMessages',
        'applyWorkspaceFileChange'
      ])
      const onConnectionError = vi.fn()
      const connection = await open('worker-timeout-test', onConnectionError)
      await connection.ready
      const change = connection.applyWorkspaceFileChange({ path: 'BP/old.json', source: '{}' })
      const changed = expect(change).rejects.toMatchObject({ code: 'closed' })
      const replacement = connection.dispose().then(() => {
        ServiceWorker.silent.clear()
        return open('worker-replacement-test', onConnectionError)
      })
      await vi.advanceTimersByTimeAsync(999)
      expect(ServiceWorker.instances).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      const next = await replacement
      await next.ready
      await changed
      expect(ServiceWorker.instances[0]?.terminated).toBe(true)
      expect(ServiceWorker.instances[1]?.terminated).toBe(false)
      // Old waits and mutation deadlines must be cleared by termination.
      await vi.advanceTimersByTimeAsync(16_000)
      expect(onConnectionError).not.toHaveBeenCalled()
      await next.applyWorkspaceFileChange({ path: 'BP/new.json', source: '{}' })
      await next.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('settles a pending workspace scan when its dedicated worker is released', async () => {
    ServiceWorker.silent = new Set(['awaitWorkspaceSeed'])
    const onConnectionError = vi.fn()
    const connection = await open('pending-scan-test', onConnectionError)
    const ready = expect(connection.ready).rejects.toMatchObject({ code: 'closed' })
    await connection.dispose()
    await ready
    expect(ServiceWorker.instances[0]?.terminated).toBe(true)
    expect(onConnectionError).not.toHaveBeenCalled()
  })

  it('reports physical termination failure after a stalled shutdown', async () => {
    vi.useFakeTimers()
    try {
      ServiceWorker.silent = new Set(['disposeSession'])
      const connection = await open('failed-termination-test')
      await connection.ready
      const terminate = vi
        .spyOn(ServiceWorker.instances[0]!, 'terminate')
        .mockImplementation(() => {
          throw new Error('worker termination failed')
        })
      const closed = expect(connection.dispose()).rejects.toThrow('worker termination failed')
      await vi.advanceTimersByTimeAsync(1_000)
      await closed
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['editor', 'project'])(
    'waits for a busy worker as long as it computes, and says so meanwhile (%s)',
    async source => {
      vi.useFakeTimers()
      try {
        const onConnectionError = vi.fn()
        const onBusy = vi.fn()
        const connection = await open('busy-test', onConnectionError, onBusy)
        await connection.ready
        await vi.advanceTimersByTimeAsync(10_000)
        for (let round = 0; round < 2; round++) {
          onBusy.mockClear()
          const busy = (ServiceWorker.busy = Promise.withResolvers<void>())
          if (source === 'editor')
            connection.send('{"jsonrpc":"2.0","method":"textDocument/didSave"}', {
              method: 'textDocument/didSave'
            })
          else void connection.applyWorkspaceFileChange({ path: 'BP/a.json', source: '{}' })
          await vi.advanceTimersByTimeAsync(15_999)
          expect(onBusy).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(300_000)
          expect(onBusy.mock.calls).toEqual([[true]])
          ServiceWorker.busy = null
          busy.resolve()
          await vi.advanceTimersByTimeAsync(60_000)
          expect(onBusy.mock.calls).toEqual([[true], [false]])
        }
        expect(onConnectionError).not.toHaveBeenCalled()
        expect(ServiceWorker.instances).toHaveLength(1)
        expect(ServiceWorker.instances[0]?.terminated).toBe(false)
        await connection.dispose()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each(['computes', 'lost the request'])(
    'stays busy until the user restarts it if the worker %s',
    async reason => {
      vi.useFakeTimers()
      try {
        const onConnectionError = vi.fn()
        const onBusy = vi.fn()
        const connection = await open('busy-restart-test', onConnectionError, onBusy)
        await connection.ready
        if (reason === 'computes') ServiceWorker.busy = Promise.withResolvers<void>()
        else ServiceWorker.silent.add('applyWorkspaceFileChange')
        const change = connection.applyWorkspaceFileChange({ path: 'BP/a.json', source: '{}' })
        const changed = expect(change).rejects.toMatchObject({ code: 'closed' })
        await vi.advanceTimersByTimeAsync(600_000)
        expect(onBusy.mock.calls).toEqual([[true]])
        const disposed = connection.dispose()
        await vi.advanceTimersByTimeAsync(1_000)
        await disposed
        await changed
        expect(ServiceWorker.instances[0]?.terminated).toBe(true)
        ServiceWorker.silent.clear()
        ServiceWorker.busy = null
        const next = await open('busy-restart-test', onConnectionError, onBusy)
        await next.ready
        await next.applyWorkspaceFileChange({ path: 'BP/a.json', source: '{}' })
        await vi.advanceTimersByTimeAsync(60_000)
        expect(onBusy).toHaveBeenLastCalledWith(false)
        expect(onConnectionError).not.toHaveBeenCalled()
        await next.dispose()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('is not busy during a long scan or while it is asked for messages again and again', async () => {
    vi.useFakeTimers()
    try {
      ServiceWorker.silent = new Set(['awaitWorkspaceSeed'])
      ServiceWorker.backgroundMessages = Array.from({ length: 24 }, () => [])
      const respond = vi.spyOn(ServiceWorker.prototype, 'respond')
      const onBusy = vi.fn()
      const connection = await open('long-wait-test', undefined, onBusy)
      void connection.ready.catch(() => undefined)
      connection.send('{"jsonrpc":"2.0","method":"textDocument/didSave"}', {
        method: 'textDocument/didSave'
      })
      // The engine answers each wait after 5 s at the latest.
      for (let wait = 0; wait < 24; wait++) {
        const busy = (ServiceWorker.busy = Promise.withResolvers<void>())
        await vi.advanceTimersByTimeAsync(5_000)
        ServiceWorker.busy = null
        busy.resolve()
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(respond).toHaveBeenCalledWith('awaitMessages')
      respond.mockRestore()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(onBusy).not.toHaveBeenCalled()
      await connection.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an idle worker crash immediately and only once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const onConnectionError = vi.fn()
      const connection = await open('idle-crash-test', onConnectionError)
      await connection.ready
      const worker = ServiceWorker.instances[0]!
      worker.onerror?.({ message: 'worker crashed while idle' } as ErrorEvent)
      worker.onerror?.({ message: 'duplicate crash event' } as ErrorEvent)
      expect(onConnectionError).toHaveBeenCalledOnce()
      expect(onConnectionError.mock.calls[0]?.[0].message).toBe('worker crashed while idle')
      expect(worker.terminated).toBe(true)
      await expect(
        connection.applyWorkspaceFileChange({ path: 'BP/a.json', source: '{}' })
      ).rejects.toThrow('worker crashed while idle')
      await connection.dispose()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('fails with the panic message before the trap reaches the worker', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const onConnectionError = vi.fn()
      const connection = await open('panic-test', onConnectionError)
      await connection.ready
      const worker = ServiceWorker.instances[0]!
      worker.onmessage?.({
        data: { type: 'salp:panic', message: 'panicked at src/lib.rs:1:1:\nboom' }
      } as MessageEvent)
      worker.onerror?.({ message: 'Uncaught RuntimeError: unreachable' } as ErrorEvent)
      expect(onConnectionError).toHaveBeenCalledOnce()
      expect(onConnectionError.mock.calls[0]?.[0].message).toBe(
        'LSP worker panicked: panicked at src/lib.rs:1:1:\nboom'
      )
      expect(worker.terminated).toBe(true)
      await connection.dispose()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('ignores empty worker messages', async () => {
    const onConnectionError = vi.fn()
    const connection = await open('empty-message-test', onConnectionError)
    await connection.ready
    const worker = ServiceWorker.instances[0]!
    expect(() => worker.onmessage?.({ data: null } as MessageEvent)).not.toThrow()
    expect(() => worker.onmessage?.({ data: undefined } as MessageEvent)).not.toThrow()
    expect(onConnectionError).not.toHaveBeenCalled()
    await connection.dispose()
  })
})

it('classifies calls after browser LSP disposal as closed', async () => {
  const connection = await open('closed-lsp-test')
  await connection.ready
  await connection.dispose()
  await expect(
    connection.applyWorkspaceFileChange({ path: 'a', source: null })
  ).rejects.toMatchObject({ code: 'closed' })
})
