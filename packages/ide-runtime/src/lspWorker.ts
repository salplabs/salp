/// <reference lib="webworker" />

import { isBedrockDataMessage } from './bedrockDataShare'
import { registerBrowserProjectRoot, type WasmServiceModule } from './browserWasmService'
import { installsVanilla, ownedBuffer, type ServiceFrameCall } from './serviceFrames'
import { loadWorkspaceWasm } from './wasmArtifacts'
import { reportWorkerPanics } from './workerPanic'
import { fromWorkerRoot, type WorkerRoot } from './workerRoots'

/**
 * Module worker that runs the language service for one project. It
 * registers the project's directory handle and otherwise forwards typed
 * service requests to WASM `dispatch`, so the page talks to it with the same
 * `ServiceClient` it uses for the desktop host.
 */
export type LspWorkerRequest =
  | { id: number; kind: 'registerRoot'; rootPath: string }
  | (ServiceFrameCall & { id: number })

export type LspWorkerReply =
  | { id: number; ok: true; result: ArrayBuffer | null }
  | { id: number; ok: false; error: string }

type LanguageWasmModule = Awaited<ReturnType<typeof loadWorkspaceWasm>> & WasmServiceModule

let wasmPromise: Promise<LanguageWasmModule> | null = null
let mutations: Promise<unknown> = Promise.resolve()

function loadWasm(): Promise<LanguageWasmModule> {
  wasmPromise ??= loadWorkspaceWasm().then(mod => {
    const serviceMod = mod as LanguageWasmModule
    if (typeof serviceMod.dispatch !== 'function') {
      throw new Error('Language WASM artifact is missing dispatch(bytes)')
    }
    return serviceMod
  })
  return wasmPromise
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
async function handle(request: LspWorkerRequest, root?: WorkerRoot): Promise<ArrayBuffer | null> {
  const mod = await loadWasm()
  if (request.kind === 'registerRoot') {
    if (!root) throw new Error('registering a project root requires a directory handle')
    registerBrowserProjectRoot(mod, request.rootPath, await fromWorkerRoot(root))
    return null
  }
  return ownedBuffer(await mod.dispatch(new Uint8Array(request.frame)))
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error)
    return String((error as { message: unknown }).message)
  return String(error)
}

reportWorkerPanics()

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
      scope.postMessage(
        { id: request.id, ok: true, result: value } satisfies LspWorkerReply,
        value ? [value] : []
      ),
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
