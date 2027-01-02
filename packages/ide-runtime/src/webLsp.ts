import { deliverBedrockDataToWorker } from './bedrockDataShare'
import { shareWorkspaceWasmWithWorker } from './wasmModuleShare'
import { registerActiveLanguageWorkerClient, registerProjectLanguageWorker } from './languageOps'
import { STORAGE_AREAS, type Request } from '@salplabs/protocol'
import { untilAborted } from '@salplabs/task-queue'
import type { LanguageServerConnection, OpenLanguageServerOptions } from './languageServer'
import { initializeParams } from '@salplabs/pegea-lsp/protocol'
import { LANGUAGE_INITIALIZATION, LanguageServerReleaseError } from './languageServer'
import { closed, openLanguageSession, type LanguageSession } from './languageSession'
import { decodeBatch } from './lspBinary'
import { portLink } from './lspPort'
import type { LspWorkerReply, LspWorkerRequest, OpenedLspWorker } from './lspWorker'
import { createVirtualWorkspaceRootUri } from './lspUris'
import { BusyWatch } from './busyWatch'
import type { ServerMessage } from '@salplabs/pegea-lsp'
import { workerPanicMessage } from './workerPanic'
import { createServiceClient } from './serviceClient'
import { decodeResponseFrame, installsVanilla, serviceFrameCall } from './serviceFrames'
import { toWorkerRoot, type WorkerRoot } from './workerRoots'

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

const WORKER_DISPOSE_TIMEOUT_MS = 1_000
const WORKER_ROOT_PATH = 'browser-lsp'

type WorkerRequestBody = LspWorkerRequest extends infer R
  ? R extends unknown
    ? Omit<R, 'id'>
    : never
  : never

function isDataCloneError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'DataCloneError'
  )
}

/** These requests can wait for the vanilla service's download lock. */
function needsVanillaPack({ domain, request }: Request): boolean {
  switch (domain) {
    case 'vanilla':
      return request.type !== 'progress' && request.type !== 'releases' && request.type !== 'status'
    case 'storage':
      return request.type === 'remove' && request.id.startsWith(`${STORAGE_AREAS.vanilla.path}:`)
    case 'knowledge':
      return (
        request.type === 'readVanilla' ||
        request.type === 'vanillaExample' ||
        request.type === 'vanillaImage'
      )
    case 'language':
      return request.type === 'query' && 'vanilla' in request.query && request.query.vanilla != null
    default:
      return false
  }
}

/** Scans and downloads may take minutes and leave the thread free. A download ends itself after 5. */
function mayTakeLong(body: WorkerRequestBody): boolean {
  return (
    body.kind === 'frame' &&
    (body.type === 'awaitWorkspaceSeed' || installsVanilla(body.domain, body.type))
  )
}

/**
 * Request/reply channel to the language worker. A crash or an undecodable
 * reply fails the channel once; the worker is then terminated and every
 * pending request rejected. A busy worker may take as long as it needs: a new
 * one would run into the same work.
 */
function createWorkerChannel(worker: Worker, watch: BusyWatch, onFailure: (error: Error) => void) {
  let nextId = 1
  const lifetime = new AbortController()
  const pending = new Map<number, Pending>()
  let failure: Error | null = null
  let terminated = false
  let terminationFailure: Error | null = null

  function terminate(): Error | null {
    if (terminated) return terminationFailure
    terminated = true
    watch.stop()
    lifetime.abort()
    try {
      worker.terminate()
    } catch (cause) {
      terminationFailure = cause instanceof Error ? cause : new Error(String(cause))
    }
    return terminationFailure
  }

  function rejectPending(error: Error): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  function release(): Error | null {
    const releaseError = terminate()
    rejectPending(releaseError ?? closed())
    return releaseError
  }

  function fail(error: Error): void {
    if (failure) return
    const releaseError = terminate()
    failure = releaseError
      ? new AggregateError(
          [error, releaseError],
          'LSP connection failed and worker termination failed',
          { cause: error }
        )
      : error
    rejectPending(failure)
    onFailure(failure)
  }

  worker.onmessage = (event: MessageEvent) => {
    const panic = workerPanicMessage(event.data)
    if (panic !== undefined) {
      fail(new Error(`LSP worker panicked: ${panic}`))
      return
    }
    const reply = event.data as LspWorkerReply | null
    if (!reply) return
    const entry = pending.get(reply.id)
    if (!entry) return
    pending.delete(reply.id)
    clearTimeout(entry.timer)
    watch.answered(entry)
    if (reply.ok) entry.resolve(reply.result)
    else entry.reject(new Error(reply.error || 'LSP worker request failed'))
  }
  worker.onerror = event => fail(new Error(event.message || 'LSP worker crashed'))
  worker.onmessageerror = () => fail(new Error('LSP worker reply could not be decoded'))

  function call(body: WorkerRequestBody, root?: WorkerRoot): Promise<unknown> {
    if (failure) return Promise.reject(failure)
    if (terminated) return Promise.reject(closed())
    const id = nextId++
    return new Promise((resolve, reject) => {
      const entry: Pending = { resolve, reject }
      // A stuck shutdown only delays termination.
      if (body.kind === 'frame' && body.type === 'disposeSession')
        entry.timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('LSP worker disposal timed out'))
        }, WORKER_DISPOSE_TIMEOUT_MS)
      pending.set(id, entry)
      try {
        // Roots are structured-cloned (not transferred) so the UI thread keeps
        // its ProjectFileSystem handle; frames are transferred.
        worker.postMessage(
          { request: { ...body, id }, handle: root },
          body.kind === 'frame' ? [body.frame] : [body.port]
        )
        if (!mayTakeLong(body)) watch.asked(entry)
      } catch (error) {
        pending.delete(id)
        clearTimeout(entry.timer)
        reject(error)
      }
    })
  }

  return { call, fail, terminate: release, signal: lifetime.signal }
}

const PREBOOT_UNCLAIMED_TTL_MS = 15_000

type PrebootEntry = {
  projectId: string
  promise: Promise<LanguageServerConnection>
  setHandlers: (handlers: Pick<OpenLanguageServerOptions, 'onConnectionError' | 'onBusy'>) => void
  activateSharedClient: () => void
  cancelExpiry: () => void
  /** Ends the worker, whether it has answered or not. */
  discard: () => void
}

let prebooted: PrebootEntry | null = null

/**
 * Start a web LSP worker early (at `t = 0`, before the Solid shell finishes
 * downloading/mounting). The subsequent `openWebLanguageServer` call claims
 * this live session in 0 ms if the restored project matches. Unclaimed workers
 * end after `PREBOOT_UNCLAIMED_TTL_MS`, even if they never answered.
 */
export function startPrebootWebLanguageServer(
  projectId: string,
  directoryHandle: Promise<FileSystemDirectoryHandle | null>
): void {
  if (prebooted || typeof Worker === 'undefined') return
  let errorHandler: ((error: Error) => void) | undefined
  let busyHandler: ((isBusy: boolean) => void) | undefined
  let deferredError: Error | null = null
  let registerShared: (() => void) | undefined
  let sharedRequested = false
  const unwanted = new AbortController()
  const promise = openWebLanguageServerInternal(
    {
      projectId,
      directoryHandle,
      signal: unwanted.signal,
      onConnectionError: error => {
        if (errorHandler) errorHandler(error)
        else deferredError = error
      },
      onBusy: isBusy => busyHandler?.(isBusy)
    },
    {
      deferSharedRegistration(register) {
        registerShared = register
        if (sharedRequested) register()
      }
    }
  )
  const discard = () => {
    unwanted.abort()
    void promise.then(conn => conn.dispose()).catch(() => {})
  }
  const expiryTimer = setTimeout(() => {
    if (prebooted?.promise !== promise) return
    prebooted = null
    discard()
  }, PREBOOT_UNCLAIMED_TTL_MS)
  promise.catch(() => {
    clearTimeout(expiryTimer)
    if (prebooted?.promise === promise) prebooted = null
  })
  prebooted = {
    projectId,
    promise,
    setHandlers({ onConnectionError: handler, onBusy }) {
      busyHandler = onBusy
      errorHandler = handler
      if (deferredError && handler) {
        const err = deferredError
        deferredError = null
        handler(err)
      }
    },
    activateSharedClient() {
      sharedRequested = true
      registerShared?.()
    },
    cancelExpiry() {
      clearTimeout(expiryTimer)
    },
    discard
  }
}

/**
 * Browser language session: the service runs inside a module worker that
 * owns the workspace WASM artifact. Main-thread WASM loading is banned, so
 * browsers that cannot structured-clone a directory handle must use desktop.
 */
export async function openWebLanguageServer(
  options: OpenLanguageServerOptions & { projectId: string }
): Promise<LanguageServerConnection> {
  const { signal } = options
  signal?.throwIfAborted()
  if (prebooted) {
    const entry = prebooted
    prebooted = null
    entry.cancelExpiry()
    if (entry.projectId === options.projectId) {
      entry.setHandlers(options)
      entry.activateSharedClient()
      signal?.addEventListener('abort', entry.discard, { once: true })
      try {
        return await entry.promise
      } catch (cause) {
        if (signal?.aborted) throw cause
        // Fall through to a fresh connection if preboot failed.
      } finally {
        signal?.removeEventListener('abort', entry.discard)
      }
    } else {
      entry.discard()
    }
  }
  return openWebLanguageServerInternal(options)
}

const NO_DIRECTORY = 'Web LSP requires a FileSystemDirectoryHandle'

/** The editors number their requests from 1. */
const INITIALIZE_ID = 0

async function openWebLanguageServerInternal(
  options: Omit<OpenLanguageServerOptions, 'directoryHandle'> & {
    projectId: string
    directoryHandle?: FileSystemDirectoryHandle | Promise<FileSystemDirectoryHandle | null>
  },
  internal?: { deferSharedRegistration?: (register: () => void) => void }
): Promise<LanguageServerConnection> {
  if (!options.directoryHandle) throw new Error(NO_DIRECTORY)
  // The script and the engine load while the page still looks for the folder.
  const worker = new Worker(new URL('./lspWorker.ts', import.meta.url), { type: 'module' })
  deliverBedrockDataToWorker(worker)
  shareWorkspaceWasmWithWorker(worker)
  let session: LanguageSession | null = null
  let opening: ((error: Error) => void) | null = null
  const watch = new BusyWatch(options.onBusy)
  const channel = createWorkerChannel(worker, watch, error => {
    if (session) session.fail(error)
    else opening?.(error)
  })
  let installing: AbortController | null = null
  const client = createServiceClient({
    invoke: async (request, signal) => {
      // An aborted query leaves immediately and never sends its frame after the install.
      while (installing && needsVanillaPack(request)) {
        signal?.throwIfAborted()
        // All waiters listen directly so a cancellable read keeps its
        // place ahead of a later removal when the install finishes.
        const finished = installing.signal
        await new Promise<void>(resolve => {
          const wake = () => resolve()
          finished.addEventListener('abort', wake, { once: true, signal })
          signal?.addEventListener('abort', wake, { once: true, signal: finished })
        })
      }
      signal?.throwIfAborted()
      const install = installsVanilla(request.domain, request.request.type)
      if (install) installing = new AbortController()
      try {
        return decodeResponseFrame(
          (await channel.call(serviceFrameCall(request as Request))) as ArrayBuffer
        )
      } catch (cause) {
        if (request.domain !== 'language' || request.request.type !== 'disposeSession') throw cause
        // The session's release callback always terminates its dedicated worker.
        // A timeout or crash during shutdown cannot prevent the next project
        // from connecting after release succeeds. Termination failures still
        // propagate through that callback; other requests keep their errors.
        return { domain: 'language', response: { type: 'empty' } }
      } finally {
        if (install) {
          installing?.abort()
          installing = null
        }
      }
    }
  })
  let registered = false
  const registerShared = () => {
    if (registered || channel.signal.aborted) return
    registered = true
    const unregisterSharedClient = registerActiveLanguageWorkerClient(client)
    channel.signal.addEventListener('abort', unregisterSharedClient, { once: true })
  }
  if (internal?.deferSharedRegistration) {
    internal.deferSharedRegistration(registerShared)
  } else {
    registerShared()
  }

  // Ending the worker rejects what it still owes.
  const { signal } = options
  const end = () => void channel.terminate()
  signal?.addEventListener('abort', end, { once: true })
  try {
    const handle = await untilAborted(Promise.resolve(options.directoryHandle), signal)
    if (!handle) throw new Error(NO_DIRECTORY)
    const rootUri = options.rootUri ?? createVirtualWorkspaceRootUri(options.projectId)
    const initialize = new TextEncoder().encode(
      JSON.stringify({
        jsonrpc: '2.0',
        id: INITIALIZE_ID,
        method: 'initialize',
        params: initializeParams(rootUri, LANGUAGE_INITIALIZATION)
      })
    )
    const { port1, port2 } = new MessageChannel()
    // The worker checks the protocol of its engine, so the first round trip is the last.
    const opened = (await channel.call(
      { kind: 'open', rootPath: WORKER_ROOT_PATH, rootUri, initialize, port: port2 },
      await untilAborted(Promise.resolve(toWorkerRoot(handle)), signal)
    )) as OpenedLspWorker
    const existingSession = openedSession(opened)
    session = await new Promise<LanguageSession>((resolve, reject) => {
      opening = reject
      openLanguageSession(client, {
        path: WORKER_ROOT_PATH,
        skipProtocolCheck: true,
        existingSession,
        // A port that fails takes the worker with it, like any other failure of it.
        link: events => portLink(port1, watch)({ ...events, onFailure: channel.fail }),
        onConnectionError: options.onConnectionError,
        release: async () => {
          const releaseError = channel.terminate()
          if (releaseError) throw releaseError
        }
      }).then(resolve, reject)
    })
    const unregisterProject = registerProjectLanguageWorker(
      options.projectId,
      client,
      WORKER_ROOT_PATH
    )
    channel.signal.addEventListener('abort', unregisterProject, { once: true })
    return session.connection
  } catch (error) {
    const releaseError = channel.terminate()
    const failure = isDataCloneError(error)
      ? new Error(
          'Web LSP requires a Worker-cloneable project directory handle — in-process WASM LSP is banned',
          { cause: error }
        )
      : error
    if (releaseError) {
      throw new LanguageServerReleaseError(
        [failure, releaseError],
        'LSP open and worker termination failed',
        { cause: failure }
      )
    }
    throw failure
  } finally {
    signal?.removeEventListener('abort', end)
  }
}

/** Takes the answer to `initialize` out of what the server said first. */
function openedSession({ sessionId, rootUri, frame }: OpenedLspWorker) {
  const { response } = decodeResponseFrame(frame)
  if (response.type !== 'messages') throw new Error(`language/sendMessages: ${response.type}`)
  const { messages, pending } = decodeBatch(response)
  const parsed = messages.map(message =>
    typeof message === 'string' ? (JSON.parse(message) as ServerMessage) : message
  )
  const answer = parsed.find(({ id, method }) => id === INITIALIZE_ID && method === undefined)
  if (!answer?.result)
    throw new Error(answer?.error?.message ?? 'The language server did not answer initialize')
  return {
    sessionId,
    rootUri,
    greeting: answer.result as LanguageServerConnection['greeting'],
    batch: { messages: parsed.filter(message => message !== answer), pending }
  }
}
