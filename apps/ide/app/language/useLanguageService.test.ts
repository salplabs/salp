import { problemsOf } from '~/workbench/problems/problemTable'
import { whenSettled } from '~/shared/settled'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { trackLifetimes } from '../../test/lifetimes'
import type { ProjectSelection } from '~/project/projectOperation'
import { flush } from '@solidjs/signals'
import type { OutsideChanges } from '@salplabs/ide-runtime/browser'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useLanguageService as createService } from './useLanguageService'
import type { LanguageRequests } from './languageRequests'
import {
  LanguageServerReleaseError,
  openLanguageServer,
  type OpenedProject
} from '@salplabs/ide-runtime/browser'

const newLifetime = trackLifetimes()
function useLanguageService({
  workspace,
  ...requests
}: LanguageRequests & { workspace: ProjectSelection }) {
  return newLifetime().run(() => {
    const service = createService(workspace)
    return { ...service, ...service.activate(requests) }
  })
}

type ConnectionEvents = {
  signal?: AbortSignal
  onConnectionError?: (error: Error) => void
  onBusy?: (isBusy: boolean) => void
  onOutsideChanges?: (changes: OutsideChanges) => void
}

const mocks = vi.hoisted(() => ({
  connections: [] as Array<
    ConnectionEvents & {
      dispose: ReturnType<typeof vi.fn>
      waitForDiagnostics: ReturnType<typeof vi.fn>
    }
  >,
  clients: [] as Array<{
    disconnect: ReturnType<typeof vi.fn>
    stored: ReturnType<typeof vi.fn>
    storedOutside: ReturnType<typeof vi.fn>
    follows: ReturnType<typeof vi.fn>
  }>,
  clientOptions: [] as Array<Record<string, any>>,
  nextOpenGate: null as Promise<void> | null,
  nextSeed: null as Promise<void> | null,
  nextInitialization: null as Promise<null> | null
}))

vi.mock('@salplabs/ide-runtime/browser', () => ({
  LanguageServerReleaseError: class extends AggregateError {},
  openLanguageServer: vi.fn(async (options: ConnectionEvents) => {
    const gate = mocks.nextOpenGate
    mocks.nextOpenGate = null
    if (gate) await gate
    const connection = {
      rootUri: 'file:///workspace',
      ready: mocks.nextSeed ?? Promise.resolve(),
      send: vi.fn(),
      waitForDiagnostics: vi.fn(async () => {}),
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      toFileUri: (path: string) => `file:///workspace/${path}`,
      toProjectPath: vi.fn((uri: string) =>
        uri.startsWith('file:///workspace/') ? uri.slice('file:///workspace/'.length) : null
      ),
      applyWorkspaceFileChange: vi.fn(async () => undefined),
      dispose: vi.fn(),
      onConnectionError: options.onConnectionError,
      onBusy: options.onBusy,
      onOutsideChanges: options.onOutsideChanges
    }
    mocks.nextSeed = null
    mocks.connections.push(connection)
    return connection
  })
}))

vi.mock('./client/appLanguageClient', () => ({
  AppLanguageClient: class {
    readonly disconnect = vi.fn()
    readonly stored = vi.fn()
    readonly storedOutside = vi.fn()
    readonly follows = vi.fn(() => false)
    private readonly initialization = mocks.nextInitialization ?? Promise.resolve(null)

    constructor(options: Record<string, any>) {
      mocks.clientOptions.push(options)
      mocks.nextInitialization = null
      mocks.clients.push(this)
    }

    connect() {
      return this.initialization
    }
  }
}))

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(openLanguageServer).mockClear()
  mocks.connections.length = 0
  mocks.clients.length = 0
  mocks.clientOptions.length = 0
  mocks.nextInitialization = null
  mocks.nextOpenGate = null
  mocks.nextSeed = null
})

function nativeService(id: string, options: Partial<LanguageRequests> = {}) {
  return useLanguageService({
    workspace: createTestProjectWorkspace({
      id,
      origin: 'native',
      locationKey: `/tmp/${id}`
    }) as never,
    loadFile: vi.fn(async () => null),
    documentOf: () => undefined,
    workspaceDocuments: () => [],
    openDocument: vi.fn(async () => null),
    openLocation: vi.fn(),
    ...options
  })
}
describe('useLanguageService connection phase', () => {
  it('moves idle → connecting → ready and nests index readiness under ready', async () => {
    let complete!: () => void
    mocks.nextSeed = new Promise<void>(resolve => {
      complete = resolve
    })
    const service = nativeService('phase')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    expect(service.indexReady()).toBe(false)
    complete()
    await vi.waitFor(() => expect(service.indexReady()).toBe(true))
    await service.disconnect()
    expect(service.status()).toBe('idle')
    expect(service.indexReady()).toBe(false)
  })

  it('reports finished builds of the current connection only', async () => {
    const service = nativeService('built')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    const { onBuilt } = mocks.clientOptions[0]!
    onBuilt()
    await vi.waitFor(() => expect(service.builtRevision()).toBe(1))
    await service.disconnect()
    onBuilt()
    await whenSettled(() => {})
    expect(service.builtRevision()).toBe(1)
  })
})

describe('useLanguageService recovery', () => {
  it('settles the initial diagnostics batch after indexing', async () => {
    const service = nativeService('diagnostics')
    await service.waitForIndex()
    await vi.waitFor(() => expect(service.diagnosticsSettled()).toBe(true))
    expect(mocks.connections[0]!.waitForDiagnostics).toHaveBeenCalledOnce()
    await service.disconnect()
  })

  it('publishes seed failures, transport failures, and explicit disconnection to waiting visual editors', async () => {
    let failSeed!: (cause: Error) => void
    mocks.nextSeed = new Promise<void>((_resolve, reject) => {
      failSeed = reject
    })
    const service = nativeService('failed-seed')
    expect(service.indexError()).toBeNull()
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    failSeed(new Error('scan failed'))
    await vi.waitFor(() =>
      expect(service.indexError()).toBe('Project indexing failed: scan failed')
    )
    expect(service.indexReady()).toBe(false)
    mocks.connections[0]!.onConnectionError?.(new Error('transport failed'))
    await vi.waitFor(() => expect(service.indexError()).toContain('transport failed'))
    await service.disconnect()
    expect(service.indexError()).toBe('Language service is disconnected.')
  })

  it('connects before indexing and publishes a revision when the initial seed completes', async () => {
    let complete!: () => void
    mocks.nextSeed = new Promise<void>(resolve => {
      complete = resolve
    })
    const service = nativeService('cold')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    expect(service.indexReady()).toBe(false)
    expect(service.indexRevision()).toBe(0)
    expect(service.indexedConnectionNow()).toBeNull()
    let navigable = false
    const waiting = service.waitForIndex().then(() => {
      navigable = true
    })
    await Promise.resolve()
    expect(navigable).toBe(false)
    complete()
    await waiting
    expect(service.indexReady()).toBe(true)
    expect(service.indexRevision()).toBe(1)
    expect(service.indexedConnectionNow()?.connection).toBe(service.connection())
    const owner = service.indexedConnectionNow()!.signal
    expect(service.indexOwner()).toBe(owner)
    expect(owner.aborted).toBe(false)
    const closing = service.disconnect()
    expect(owner.aborted).toBe(true)
    expect(service.indexedConnectionNow()).toBeNull()
    await closing
    expect(service.indexReady()).toBe(false)
  })

  it('waits for the initial handshake for linked animation navigation', async () => {
    let initialize!: (value: null) => void
    mocks.nextInitialization = new Promise<null>(resolve => {
      initialize = resolve
    })
    const service = nativeService('handshake')
    await vi.waitFor(() => expect(mocks.clients).toHaveLength(1))
    const waiting = service.waitForIndex()
    initialize(null)
    await waiting
    expect(service.indexReady()).toBe(true)
    await service.disconnect()
  })

  it('does not publish a seed completion from a retired connection', async () => {
    let complete!: () => void
    mocks.nextSeed = new Promise<void>(resolve => {
      complete = resolve
    })
    const service = nativeService('retired')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    await service.disconnect()
    complete()
    await Promise.resolve()
    expect(service.indexReady()).toBe(false)
    expect(service.indexRevision()).toBe(0)
  })

  it('awaits host disposal before acknowledging disconnection', async () => {
    const service = nativeService('closing')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    mocks.connections[0]!.dispose.mockImplementation(async () => {
      await gate
    })
    let settled = false
    const close = service.disconnect().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    finish()
    await close
    expect(service.connection()).toBeNull()
  })
  it('releases the host even if client disconnection fails and reports the failure', async () => {
    const service = nativeService('failed-close')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    mocks.clients[0]!.disconnect.mockImplementation(() => {
      throw new Error('client disconnection failed')
    })
    await expect(service.disconnect()).rejects.toThrow('client disconnection failed')
    expect(mocks.connections[0]!.dispose).toHaveBeenCalledOnce()
    await whenSettled()
    expect(service.status()).toBe('error')
    expect(service.connection()).toBeNull()
  })

  it('waits for an already detached host before opening a replacement', async () => {
    const project = { id: 'switch-close', origin: 'native', locationKey: '/tmp/switch-close' }
    const service = useLanguageService({
      workspace: createTestProjectWorkspace(project) as never,
      loadFile: async () => null,
      documentOf: () => undefined,
      workspaceDocuments: () => [],
      openDocument: vi.fn(async () => null),
      openLocation: vi.fn()
    })
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    mocks.connections[0]!.dispose.mockImplementation(() => gate)
    const closing = service.disconnect()
    const replacing = service.bindProject(project as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.connections).toHaveLength(1)
    finish()
    await Promise.all([closing, replacing])
    expect(mocks.connections).toHaveLength(2)
    await service.disconnect()
  })

  it('awaits release of a host still opening when disconnection starts', async () => {
    const service = useLanguageService({
      workspace: createTestProjectWorkspace(null),
      loadFile: async () => null,
      documentOf: () => undefined,
      workspaceDocuments: () => [],
      openDocument: vi.fn(async () => null),
      openLocation: vi.fn()
    })
    let finish!: () => void
    mocks.nextOpenGate = new Promise<void>(resolve => {
      finish = resolve
    })
    const connecting = service.bindProject({
      id: 'late-open',
      origin: 'native',
      locationKey: '/tmp/late-open'
    } as never)
    await vi.waitFor(() => expect(mocks.nextOpenGate).toBeNull())
    let closed = false
    const closing = service.disconnect().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    finish()
    await Promise.all([connecting, closing])
    expect(mocks.connections[0]!.dispose).toHaveBeenCalledOnce()
    expect(mocks.clients).toHaveLength(0)
    expect(service.status()).toBe('idle')
  })

  describe('while a server opens', () => {
    const project = (id: string) =>
      ({ id, origin: 'native', locationKey: `/tmp/${id}` }) as unknown as OpenedProject
    /** The next server never answers. Its opening ends with the signal, as the runtime promises. */
    function silentServer(end = (signal: AbortSignal): unknown => signal.reason) {
      vi.mocked(openLanguageServer).mockImplementationOnce(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal!.addEventListener('abort', () => reject(end(signal!)))
          })
      )
    }
    const opened = () => vi.mocked(openLanguageServer).mock.calls.map(([options]) => options)

    it('restarts a server that never answers', async () => {
      silentServer()
      const service = nativeService('silent')
      await vi.waitFor(() => expect(opened()).toHaveLength(1))
      expect(service.status()).toBe('connecting')
      await service.restart()
      expect(opened()[0]!.signal!.aborted).toBe(true)
      expect(opened()[1]!.signal!.aborted).toBe(false)
      expect(service.status()).toBe('ready')
      await service.disconnect()
    })

    it('switches to another project while a server never answers', async () => {
      silentServer()
      const service = nativeService('silent')
      await vi.waitFor(() => expect(opened()).toHaveLength(1))
      await service.bindProject(project('next'))
      expect(opened().map(({ projectId }) => projectId)).toEqual(['silent', 'next'])
      expect(opened()[0]!.signal!.aborted).toBe(true)
      expect(service.status()).toBe('ready')
      await service.disconnect()
    })

    it('does not blame the next project for an opening that failed', async () => {
      silentServer(() => new Error('The first project is broken'))
      const service = nativeService('broken')
      await vi.waitFor(() => expect(opened()).toHaveLength(1))
      await service.bindProject(project('next'))
      expect(service.status()).toBe('ready')
      expect(service.error()).toBeNull()
      await service.disconnect()
    })

    it('reports a server that could not be ended', async () => {
      silentServer(
        () => new LanguageServerReleaseError([], 'LSP open and worker termination failed')
      )
      const service = nativeService('immortal')
      await vi.waitFor(() => expect(opened()).toHaveLength(1))
      await service.bindProject(project('next'))
      expect(opened()).toHaveLength(1)
      expect(service.status()).toBe('error')
      expect(service.error()).toContain('worker termination failed')
      await service.disconnect()
    })
  })

  it('reopens a failed transport and reattaches the editor client automatically', async () => {
    vi.useFakeTimers()
    const project = createTestProjectWorkspace({
      id: 'demo',
      origin: 'native',
      locationKey: '/tmp/demo'
    })
    const service = useLanguageService({
      workspace: project as never,
      loadFile: vi.fn(async () => null),
      documentOf: () => undefined,
      workspaceDocuments: () => [],
      openDocument: vi.fn(async () => null),
      openLocation: vi.fn()
    })

    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    expect(mocks.connections).toHaveLength(1)

    mocks.connections[0]?.onConnectionError?.(new Error('transport stalled'))
    await whenSettled()
    expect(service.status()).toBe('recovering')
    expect(service.error()).toContain('Reconnecting')

    await vi.advanceTimersByTimeAsync(250)
    await vi.waitFor(() => expect(service.status()).toBe('ready'))

    expect(mocks.connections).toHaveLength(2)
    expect(mocks.connections[0]?.dispose).toHaveBeenCalledOnce()
    expect(mocks.clients[0]?.disconnect).toHaveBeenCalledOnce()
    expect(service.connection()).toBe(mocks.connections[1])
    await service.disconnect()
  })

  it('shows a busy server until it answers or the user restarts it', async () => {
    const service = nativeService('busy')
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    const [first] = mocks.connections
    first!.onBusy!(true)
    await whenSettled()
    expect(service.busy()).toBe(true)
    expect(service.status()).toBe('ready')
    first!.onBusy!(false)
    await whenSettled()
    expect(service.busy()).toBe(false)

    first!.onBusy!(true)
    await service.restart()
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    expect(first!.dispose).toHaveBeenCalledOnce()
    expect(service.busy()).toBe(false)
    // The old server has nothing to say about the new one.
    first!.onBusy!(true)
    await whenSettled()
    expect(service.busy()).toBe(false)
    await service.disconnect()
  })

  it('disposes the connection and client when initialization fails', async () => {
    let rejectInitialization!: (error: Error) => void
    mocks.nextInitialization = new Promise<null>((_resolve, reject) => {
      rejectInitialization = reject
    })
    const service = nativeService('demo')
    await vi.waitFor(() => expect(mocks.clients).toHaveLength(1))
    rejectInitialization(new Error('initialize timed out'))
    await vi.waitFor(() => expect(service.status()).toBe('error'))

    expect(mocks.connections[0]?.dispose).toHaveBeenCalledOnce()
    expect(mocks.clients[0]?.disconnect).toHaveBeenCalledOnce()
    expect(service.connection()).toBeNull()
    await service.disconnect()
  })

  it('disposes resources immediately when disconnected during the handshake', async () => {
    let initialize!: (value: null) => void
    mocks.nextInitialization = new Promise<null>(resolve => {
      initialize = resolve
    })
    const service = nativeService('demo')
    await vi.waitFor(() => expect(mocks.clients).toHaveLength(1))
    await service.disconnect()

    expect(mocks.connections[0]?.dispose).toHaveBeenCalledOnce()
    expect(mocks.clients[0]?.disconnect).toHaveBeenCalledOnce()
    initialize(null)
    await Promise.resolve()
    expect(service.status()).toBe('idle')
    expect(service.connection()).toBeNull()
    expect(mocks.connections[0]?.dispose).toHaveBeenCalledOnce()
  })

  it('rejects a pending index waiter when handshake recovery ends in disposal failure', async () => {
    let initialize!: (value: null) => void
    mocks.nextInitialization = new Promise<null>(resolve => {
      initialize = resolve
    })
    const service = nativeService('failed-handshake')
    await vi.waitFor(() => expect(mocks.clients).toHaveLength(1))
    const finished = vi.fn()
    const waiting = service.waitForIndex().then(
      () => finished('ready'),
      cause => finished(cause instanceof Error ? cause.message : String(cause))
    )
    mocks.connections[0]!.dispose.mockRejectedValueOnce(new Error('host disposal failed'))
    mocks.connections[0]!.onConnectionError?.(new Error('worker stopped during initialize'))
    try {
      await vi.waitFor(() => expect(service.status()).toBe('error'))
      await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce())
      expect(finished).not.toHaveBeenCalledWith('ready')
      await waiting
    } finally {
      initialize(null)
      await service.disconnect()
    }
  })

  it('cannot publish a failed connection when its handshake completes during recovery', async () => {
    vi.useFakeTimers()
    let initialize!: (value: null) => void
    mocks.nextInitialization = new Promise<null>(resolve => {
      initialize = resolve
    })
    const service = nativeService('demo')
    await vi.waitFor(() => expect(mocks.clients).toHaveLength(1))
    mocks.connections[0]?.onConnectionError?.(new Error('worker crashed'))
    initialize(null)
    await Promise.resolve()

    await whenSettled()
    expect(service.status()).toBe('recovering')
    expect(service.connection()).toBeNull()
    expect(mocks.connections[0]?.dispose).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(250)
    await vi.waitFor(() => expect(service.status()).toBe('ready'))
    expect(service.connection()).toBe(mocks.connections[1])
    await service.disconnect()
  })
})

describe('useLanguageService recovery budget and diagnostics', () => {
  async function failAndReconnect(lsp: ReturnType<typeof nativeService>) {
    const before = mocks.connections.length
    mocks.connections.at(-1)?.onConnectionError?.(new Error('worker crashed'))
    await vi.advanceTimersByTimeAsync(4_000)
    await vi.waitFor(() => expect(mocks.connections.length).toBe(before + 1))
    await vi.waitFor(() => expect(lsp.status()).toBe('ready'))
  }

  it('stops reconnecting after repeated failures that never become healthy', async () => {
    vi.useFakeTimers()
    const lsp = nativeService('budget')
    await vi.waitFor(() => expect(lsp.status()).toBe('ready'))
    for (let attempt = 0; attempt < 5; attempt++) {
      await failAndReconnect(lsp)
    }
    const opened = mocks.connections.length
    mocks.connections.at(-1)?.onConnectionError?.(new Error('worker crashed'))
    await whenSettled()
    expect(lsp.status()).toBe('error')
    expect(lsp.error()).toContain(`after 5 reconnect attempts`)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.connections).toHaveLength(opened)
    expect(mocks.connections.at(-1)?.dispose).toHaveBeenCalledOnce()
    expect(lsp.log().at(-1)).toMatchObject({ level: 'error' })
    expect(lsp.log().at(-1)!.message).toBe(
      `Language server stopped after 5 reconnect attempts (worker crashed). Restart it from the status bar.`
    )

    await lsp.restart()
    expect(lsp.status()).toBe('ready')
    expect(mocks.connections).toHaveLength(opened + 1)
    // A manual restart grants a fresh budget.
    await failAndReconnect(lsp)
    await lsp.disconnect()
  })

  it('grants a fresh budget to connections that stayed healthy', async () => {
    vi.useFakeTimers()
    const lsp = nativeService('healthy')
    await vi.waitFor(() => expect(lsp.status()).toBe('ready'))
    for (let attempt = 0; attempt < 10; attempt++) {
      await vi.advanceTimersByTimeAsync(31_000)
      await failAndReconnect(lsp)
    }
    expect(lsp.status()).toBe('ready')
    await lsp.disconnect()
  })

  it('logs lifecycle events and includes them in the diagnostics report', async () => {
    const lsp = nativeService('report')
    await vi.waitFor(() => expect(lsp.status()).toBe('ready'))
    await vi.waitFor(() =>
      expect(lsp.log().some(entry => entry.message.startsWith('Project indexed'))).toBe(true)
    )
    const messages = lsp.log().map(entry => entry.message)
    expect(messages[0]).toBe('Connecting to the language server…')
    expect(messages.some(message => message.startsWith('Connected in'))).toBe(true)
    const report = lsp.diagnosticsReport()
    expect(report).toContain('Status: ready')
    expect(report).toContain('Project: native (report)')
    expect(report).toContain('Connecting to the language server…')
    lsp.clearLog()
    expect(lsp.diagnosticsReport()).not.toContain('Connecting to the language server…')
    await whenSettled()
    expect(lsp.log()).toEqual([])
    await lsp.disconnect()
  })
})

describe('files other programs change', () => {
  it('raises the index revision once per update and passes the paths on', async () => {
    const onOutsideChanges = vi.fn()
    const lsp = nativeService('outside')
    const stop = lsp.onOutsideChanges(onOutsideChanges)
    await vi.waitFor(() => expect(lsp.indexReady()).toBe(true))
    const before = lsp.indexRevision()
    const changes = { paths: ['BP/a.json', 'RP/b.png'], everything: false }
    const connection = mocks.connections.at(-1)!
    connection.onOutsideChanges!(changes)
    flush()
    expect(lsp.indexRevision()).toBe(before + 1)
    expect(onOutsideChanges).toHaveBeenCalledExactlyOnceWith(changes)
    expect(mocks.clients.at(-1)!.storedOutside).toHaveBeenCalledExactlyOnceWith(changes)
    stop()
    connection.onOutsideChanges!(changes)
    expect(onOutsideChanges).toHaveBeenCalledOnce()
    lsp.onOutsideChanges(onOutsideChanges)

    // A connection that was given up has nothing to say about this project.
    await lsp.disconnect()
    connection.onOutsideChanges!(changes)
    expect(onOutsideChanges).toHaveBeenCalledOnce()
  })
})

describe('useLanguageService problems and indexing', () => {
  const diagnostic = (severity: number) => ({
    severity,
    message: 'm',
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
  })

  it('collects diagnostics per project path', async () => {
    vi.useFakeTimers()
    const lsp = nativeService('problems')
    await vi.waitFor(() => expect(lsp.status()).toBe('ready'))
    const options = mocks.clientOptions[0]!

    options.onDiagnostics('file:///workspace/BP/a.json', [diagnostic(1), diagnostic(2)])
    options.onDiagnostics('file:///workspace/BP/b.json', [diagnostic(3)])
    options.onDiagnostics('file:///workspace/BP/.salp-scratch/flow.json', [diagnostic(3)])
    expect(lsp.problemTable.size).toBe(0)
    await vi.advanceTimersByTimeAsync(50)
    expect([...problemsOf(lsp.problemTable).keys()]).toEqual(['BP/a.json', 'BP/b.json'])
    expect(
      [...problemsOf(lsp.problemTable).values()].map(batch => batch.map(item => item.severity))
    ).toEqual([[1, 2], [3]])

    options.onDiagnostics('file:///workspace/BP/a.json', [])
    await vi.advanceTimersByTimeAsync(50)
    expect([...problemsOf(lsp.problemTable).keys()]).toEqual(['BP/b.json'])

    // Results from a replaced connection are ignored and the store is reset.
    await lsp.restart()
    expect(lsp.problemTable.size).toBe(0)
    options.onDiagnostics('file:///workspace/BP/c.json', [diagnostic(1)])
    await vi.advanceTimersByTimeAsync(50)
    expect(lsp.problemTable.size).toBe(0)
    await lsp.disconnect()
  })

  it('tracks the indexing progress the server reports', async () => {
    const lsp = nativeService('indexing')
    await vi.waitFor(() => expect(lsp.status()).toBe('ready'))
    const { onProgress } = mocks.clientOptions[0]!
    onProgress('other-token', { kind: 'begin', title: 'Other' })
    await whenSettled()
    expect(lsp.indexing()).toBeNull()
    onProgress('salp/indexing', { kind: 'begin', title: 'Indexing project', percentage: 0 })
    await whenSettled()
    expect(lsp.indexing()).toEqual({ percentage: 0, message: null })
    onProgress('salp/indexing', { kind: 'report', message: '50/100 files', percentage: 50.4 })
    await whenSettled()
    expect(lsp.indexing()).toEqual({ percentage: 50, message: '50/100 files' })
    onProgress('salp/indexing', { kind: 'end', message: 'Indexed 100 files' })
    await whenSettled()
    expect(lsp.indexing()).toBeNull()
    expect(lsp.log().map(entry => entry.message)).toContain('Indexed 100 files')
    await lsp.disconnect()
  })
})

it('revokes inbound callbacks when a project is reopened with the same id', async () => {
  const project = createTestProjectWorkspace({
    id: 'same',
    origin: 'native',
    locationKey: '/tmp/same'
  })
  let finish!: (value: { path: string; content: string }) => void
  const openLocation = vi.fn()
  const service = useLanguageService({
    workspace: project as never,
    loadFile: () =>
      new Promise(resolve => {
        finish = resolve
      }),
    documentOf: () => undefined,
    workspaceDocuments: () => [],
    openDocument: vi.fn(async () => null),
    openLocation
  })
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  const old = mocks.clientOptions[0]!
  const pending = old.loadFile('a.json')
  project.select(() => ({ ...project.projectNow() }))
  finish({ path: 'a.json', content: '{}' })
  expect(await pending).toBeNull()
  await old.openLocation('a.json')
  expect(openLocation).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(mocks.connections).toHaveLength(2))
  await service.disconnect()
})

it('captures notifications before IO and never redirects them to a reconnected language session', async () => {
  const service = nativeService('lease')
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  const notify = service.captureWorkspaceFileChanges()
  await service.restart()
  const current = service.connection()!
  await notify('a.json', '{"old":true}', 17)
  expect(current.applyWorkspaceFileChange).not.toHaveBeenCalled()
  await service.captureWorkspaceFileChanges()('a.json', '{"new":true}', 18)
  expect(current.applyWorkspaceFileChange).toHaveBeenCalledWith({
    path: 'a.json',
    source: '{"new":true}',
    revision: 18
  })
  await service.disconnect()
})

it('keeps notifications admitted during the same connection handshake', async () => {
  let initialize!: (value: null) => void
  mocks.nextInitialization = new Promise(resolve => {
    initialize = resolve
  })
  const service = useLanguageService({
    workspace: createTestProjectWorkspace({
      id: 'handshake-notify',
      origin: 'native',
      locationKey: '/tmp/lease'
    }) as never,
    loadFile: async () => null,
    documentOf: () => undefined,
    workspaceDocuments: () => [],
    openDocument: vi.fn(async () => null),
    openLocation: vi.fn()
  })
  const notify = service.captureWorkspaceFileChanges()
  await vi.waitFor(() => expect(mocks.clients).toHaveLength(1))
  initialize(null)
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  await notify('a.json', '{"created":true}', 19)
  expect(service.connection()!.applyWorkspaceFileChange).toHaveBeenCalledWith({
    path: 'a.json',
    source: '{"created":true}',
    revision: 19
  })
  await service.disconnect()
})

it('ignores a notification failure belonging to a retired connection generation', async () => {
  const service = useLanguageService({
    workspace: createTestProjectWorkspace({
      id: 'late-notification',
      origin: 'native',
      locationKey: '/tmp/lease'
    }) as never,
    loadFile: async () => null,
    documentOf: () => undefined,
    workspaceDocuments: () => [],
    openDocument: vi.fn(async () => null),
    openLocation: vi.fn()
  })
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  let fail!: (cause: Error) => void
  vi.mocked(service.connection()!.applyWorkspaceFileChange).mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject
      })
  )
  const pending = service.captureWorkspaceFileChanges()('a.json', '{}')
  await service.restart()
  fail(new Error('closed old transport'))
  await expect(pending).resolves.toBeUndefined()
  await service.disconnect()
})

it('batches notifications without redirecting them after a language-session replacement', async () => {
  const service = nativeService('bulk')
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  const connection = service.connection()!
  const batch = vi.fn(async (_changes: readonly { path: string }[]) => {})
  connection.applyWorkspaceFileChanges = batch
  const notify = service.captureWorkspaceFileChanges()
  const changes = Array.from({ length: 300 }, (_, index) => ({
    path: `BP/${index}.json`,
    source: '{}',
    revision: 42
  }))
  await notify.batch(changes)
  expect(batch.mock.calls.map(([chunk]) => chunk.length)).toEqual([128, 128, 44])
  expect(connection.applyWorkspaceFileChange).not.toHaveBeenCalled()
  await service.restart()
  await notify.batch(changes)
  expect(batch).toHaveBeenCalledTimes(3)
  await service.disconnect()
})

it('leaves out the text of files whose edits the server gets anyway', async () => {
  const service = nativeService('followed')
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  const connection = service.connection()!
  const [client] = mocks.clients
  client!.follows.mockReturnValue(true)
  const notify = service.captureWorkspaceFileChanges()
  await notify('BP/a.json', '{"typed":true}')
  expect(connection.applyWorkspaceFileChange).not.toHaveBeenCalled()
  // A build needs to know which text its revision is about.
  await notify('BP/a.json', '{"saved":true}', 7)
  expect(connection.applyWorkspaceFileChange).toHaveBeenCalledOnce()
  expect(client!.stored).toHaveBeenCalledWith('file:///workspace/BP/a.json')
  await service.disconnect()
})

it('releases index waiters on disconnect even when the server never finishes indexing', async () => {
  mocks.nextSeed = new Promise(() => {})
  const service = nativeService('unfinished')
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
  const rejected = vi.fn()
  void service.waitForIndex().catch(rejected)
  await service.disconnect()
  await vi.waitFor(() =>
    expect(rejected).toHaveBeenCalledWith(new Error('Workspace operation is stale'))
  )
})

it('waits for request handlers before connecting to an already open project', async () => {
  const workspace = createTestProjectWorkspace({
    id: 'one',
    origin: 'native',
    locationKey: '/one'
  } as OpenedProject)
  const owner = newLifetime()
  const service = owner.run(() => createService(workspace))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(service.status()).toBe('idle')
  expect(openLanguageServer).not.toHaveBeenCalled()
  owner.run(() =>
    service.activate({
      loadFile: async () => null,
      documentOf: () => undefined,
      workspaceDocuments: () => [],
      openDocument: async () => null,
      openLocation: vi.fn()
    })
  )
  await vi.waitFor(() => expect(service.status()).toBe('ready'))
})
