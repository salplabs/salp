/// <reference lib="webworker" />

import { isBedrockDataMessage } from './bedrockDataShare'
import {
  createBrowserServiceClientFromModule,
  registerBrowserProjectRoot,
  type WasmServiceModule
} from './browserWasmService'
import {
  encodeRequestFrame,
  installsVanilla,
  ownedBuffer,
  type ServiceFrameCall
} from './serviceFrames'
import { serveEditorPort } from './lspPort'
import { loadWorkspaceWasm } from './wasmArtifacts'
import { workspaceModuleOffered } from './wasmModuleShare'
import { reportWorkerPanics } from './workerPanic'
import { fromWorkerRoot, type WorkerRoot } from './workerRoots'

/**
 * Module worker that runs the language service for one project. One message
 * opens the project and introduces the editors to the server. Otherwise it
 * forwards typed service requests to WASM `dispatch`, so the page talks to it
 * with the same `ServiceClient` it uses for the desktop host.
 */
export type LspWorkerRequest =
  | {
      id: number
      kind: 'open'
      rootPath: string
      rootUri: string
      initialize: Uint8Array
      port: MessagePort
    }
  | (ServiceFrameCall & { id: number })

export type LspWorkerReply =
  | { id: number; ok: true; result: ArrayBuffer | OpenedLspWorker }
  | { id: number; ok: false; error: string }

/** The session, and the frame with everything the server said to `initialize`. */
export type OpenedLspWorker = { sessionId: string; rootUri: string; frame: ArrayBuffer }

type LanguageWasmModule = Awaited<ReturnType<typeof loadWorkspaceWasm>> & WasmServiceModule

let wasmPromise: Promise<LanguageWasmModule> | null = null
let mutations: Promise<unknown> = Promise.resolve()

function loadWasm(): Promise<LanguageWasmModule> {
  if (wasmPromise) return wasmPromise
  const attempt = loadWorkspaceWasm().then(mod => {
    const serviceMod = mod as LanguageWasmModule
    if (typeof serviceMod.dispatch !== 'function') {
      throw new Error('Language WASM artifact is missing dispatch(bytes)')
    }
    return serviceMod
  })
  wasmPromise = attempt
  // The next request tries again and reports its own error.
  void attempt.catch(() => {
    if (wasmPromise === attempt) wasmPromise = null
  })
  return attempt
}

/** Editor messages and requests that change the session take turns, wherever they came in. */
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const result = mutations.then(work)
  mutations = result.catch(() => undefined)
  return result
}

async function open(
  { rootPath, rootUri, initialize, port }: Extract<LspWorkerRequest, { kind: 'open' }>,
  root: WorkerRoot | undefined
): Promise<OpenedLspWorker> {
  if (!root) throw new Error('opening a project requires a directory handle')
  const [mod, directory] = await Promise.all([loadWasm(), fromWorkerRoot(root)])
  registerBrowserProjectRoot(mod, rootPath, directory)
  const { sessionId, rootUri: openedUri } = await createBrowserServiceClientFromModule(mod).request(
    {
      domain: 'language',
      request: { type: 'openSession', path: rootPath, rootUri }
    }
  )
  // The page reads the answer, so its frame passes unparsed like any other.
  const frame = await mod.dispatch(
    encodeRequestFrame({
      domain: 'language',
      request: { type: 'sendMessages', sessionId, messages: [initialize] }
    })
  )
  serveEditorPort(port, sessionId, (bytes, isOrdered) => {
    const run = async () => mod.dispatch(bytes)
    return isOrdered ? inOrder(run) : run()
  })
  return { sessionId, rootUri: openedUri, frame: ownedBuffer(frame) }
}

/** Waiting requests must not hold up edits queued behind them. */
function waitsForWork(request: LspWorkerRequest): boolean {
  return (
    request.kind === 'frame' &&
    request.domain === 'language' &&
    (request.type === 'awaitWorkspaceSeed' || request.type === 'awaitMessages')
  )
}

/** Frames pass to WASM and back unparsed; the page decodes the reply. */
async function handle(
  request: LspWorkerRequest,
  root?: WorkerRoot
): Promise<ArrayBuffer | OpenedLspWorker> {
  if (request.kind === 'open') return open(request, root)
  const mod = await loadWasm()
  return ownedBuffer(await mod.dispatch(new Uint8Array(request.frame)))
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error)
    return String((error as { message: unknown }).message)
  return String(error)
}

reportWorkerPanics()
// The page created this worker for a project, so the engine is needed whatever comes first.
void workspaceModuleOffered.then(loadWasm).catch(() => undefined)

self.onmessage = (event: MessageEvent) => {
  // Main-thread catalog share also fires `onmessage` (receiver uses addEventListener).
  if (isBedrockDataMessage(event.data)) return
  const { request, handle: root } = event.data as {
    request: LspWorkerRequest
    handle?: WorkerRoot
  }
  const scope = self as unknown as DedicatedWorkerGlobalScope
  // Workspace scans release Rust borrows before awaiting filesystem I/O, so
  // host mutations stay ordered. Long-polls only observe and run beside them.
  const ordered = !waitsForWork(request)
  const result = ordered ? mutations.then(() => handle(request, root)) : handle(request, root)
  // Start after earlier pack reads, but don't hold up later progress polls or edits.
  const install = request.kind === 'frame' && installsVanilla(request.domain, request.type)
  if (ordered && !install) mutations = result.catch(() => undefined)
  result.then(
    value =>
      scope.postMessage({ id: request.id, ok: true, result: value } satisfies LspWorkerReply, [
        value instanceof ArrayBuffer ? value : value.frame
      ]),
    (error: unknown) =>
      scope.postMessage({
        id: request.id,
        ok: false,
        error:
          request.kind === 'frame'
            ? `${request.domain}/${request.type}: ${describeError(error)}`
            : describeError(error)
      } satisfies LspWorkerReply)
  )
}
