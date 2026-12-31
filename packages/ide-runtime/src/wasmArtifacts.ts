import {
  installWorkerBedrockDataReceiver,
  invalidateSharedBedrockBytes,
  loadSharedBedrockBytes,
  resetBedrockDataShare
} from './bedrockDataShare'
import {
  deleteDurableAsset,
  deleteDurableCache,
  consumeDurableAssetResponse,
  shouldUseDurableAssetCache,
  WASM_ASSET_CACHE
} from './durableAssetCache'
import {
  installWasmShareReceiver,
  loadDeferredModule,
  requestWorkspaceModule,
  wasmFetchLock
} from './wasmModuleShare'
import { assertProtocol, HostFailure, hostErrorFromUnknown, type HostCapability } from './protocol'
/**
 * Lazy WASM artifact loaders (architecture Step 7 / Phase 2).
 *
 * Each loader imports an artifact-specific package export
 * (`@salplabs/salp-wasm/workspace|world`). Combined main-thread loading is
 * banned: these must run inside a Worker (or Node/Vitest test harness).
 *
 * Bedrock catalog bytes are shared across workers via `bedrockDataShare`
 * (Cache Storage + Web Locks, plus optional main-thread transferable delivery).
 * The page compiles the workspace engine once for all its workers (`wasmModuleShare`).
 * `.wasm` binaries use the same durable Cache Storage (`salp-wasm-artifacts-v1`)
 * across page loads when running in the browser IDE.
 */

type WorkspaceModule = typeof import('@salplabs/salp-wasm/workspace')
type WorldModule = typeof import('@salplabs/salp-wasm/world')
type ArtifactKind = 'workspace' | 'world'

/** What each engine must advertise before its worker uses it. */
const REQUIRED_CAPABILITIES: Record<ArtifactKind, HostCapability[]> = {
  workspace: ['build', 'language'],
  world: ['world']
}

installWorkerBedrockDataReceiver()
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope)
  installWasmShareReceiver(self)

/** True when running under Vitest / Node where Workers may be stubbed. */
function isTestHarness(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env
  return !!(env?.VITEST || env?.NODE_ENV === 'test')
}

/**
 * Main-thread WASM init is forbidden. Callers must load artifacts
 * from their owning worker (workspace / world).
 */
export function assertWasmWorkerContext(label: string): void {
  if (isTestHarness()) return
  const workerScope =
    typeof self !== 'undefined' &&
    typeof (self as unknown as { importScripts?: unknown }).importScripts === 'function'
  const dedicated =
    typeof WorkerGlobalScope !== 'undefined' &&
    typeof self !== 'undefined' &&
    self instanceof WorkerGlobalScope
  if (workerScope || dedicated) return
  throw new Error(`${label}: WASM must not load on the main thread — use the artifact worker`)
}

async function resolveWasmAssetUrl(kind: ArtifactKind): Promise<string> {
  const urls = await import('@salplabs/salp-wasm/wasm-urls')
  switch (kind) {
    case 'workspace':
      return urls.workspaceWasmUrl
    case 'world':
      return urls.worldWasmUrl
  }
}

type WasmArtifactModule = {
  default: (
    module_or_path?: BufferSource | Response | URL | string | { module_or_path: WebAssembly.Module }
  ) => Promise<unknown>
  protocolInfo: () => unknown
  provideDeferredModule?: (module: WebAssembly.Module) => void
  initializeBedrockDataAsync: (bytes: Uint8Array) => Promise<void>
}

/**
 * Instantiate the page's compiled workspace engine when it offers one.
 * Otherwise load WASM bytes via durable Cache Storage when enabled; otherwise let
 * wasm-bindgen's default() fetch (HTTP / SW / Tauri asset protocol).
 *
 * On compile/instantiate failure, delete the poisoned durable entry and retry
 * once from the network so a bad Cache Storage payload cannot stick forever.
 */
async function instantiateArtifact(kind: ArtifactKind, wasm: WasmArtifactModule): Promise<void> {
  const shared = kind === 'workspace' ? await requestWorkspaceModule() : null
  if (shared) {
    await wasm.default({ module_or_path: shared.module })
    provideDeferred(wasm, shared.deferred)
    return
  }
  await loadOwnArtifact(kind, wasm)
  if (kind === 'workspace') provideDeferred(wasm, loadDeferredModule())
}

/** Without them, the first call of a deferred function requests them itself. */
function provideDeferred(
  wasm: WasmArtifactModule,
  deferred: Promise<WebAssembly.Module | null>
): void {
  void deferred.then(
    module => module && wasm.provideDeferredModule?.(module),
    () => {}
  )
}

async function loadOwnArtifact(kind: ArtifactKind, wasm: WasmArtifactModule): Promise<void> {
  if (!shouldUseDurableAssetCache()) {
    await wasm.default()
    return
  }
  const url = await resolveWasmAssetUrl(kind)
  const lockName = wasmFetchLock(kind)

  const instantiateFromCache = async (forceNetwork: boolean): Promise<void> => {
    await consumeDurableAssetResponse({
      consume: async response => {
        await wasm.default(response)
      },
      cacheName: WASM_ASSET_CACHE,
      url,
      lockName,
      contentType: 'application/wasm',
      forceNetwork
    })
  }

  try {
    await instantiateFromCache(false)
  } catch (error) {
    await deleteDurableAsset(WASM_ASSET_CACHE, url)
    try {
      await instantiateFromCache(true)
    } catch {
      // Prefer the original compile/instantiate error for diagnostics.
      throw error
    }
  }
}

async function loadArtifact<T extends WasmArtifactModule>(
  kind: ArtifactKind,
  importer: () => Promise<T>
): Promise<T> {
  assertWasmWorkerContext(`load${kind[0]!.toUpperCase()}${kind.slice(1)}Wasm`)
  try {
    const [wasm, bytes] = await Promise.all([
      importer().then(async mod => {
        await instantiateArtifact(kind, mod)
        assertProtocol(mod.protocolInfo(), REQUIRED_CAPABILITIES[kind])
        return mod
      }),
      loadSharedBedrockBytes()
    ])
    try {
      await wasm.initializeBedrockDataAsync(bytes)
    } catch (error) {
      // Refetch after rejected bytes so a repaired deployment can recover.
      await invalidateSharedBedrockBytes()
      throw error
    }
    return wasm
  } catch (error) {
    const failure = hostErrorFromUnknown(error)
    throw new HostFailure({
      ...failure,
      message:
        `Failed to load @salplabs/salp-wasm/${kind} artifact (${failure.message}). ` +
        'Run `pnpm package:wasm` to generate the split artifacts under packages/salp-wasm.'
    })
  }
}

/** Share active/successful initialization, while allowing a failed attempt to retry. */
function createArtifactLoader<T extends WasmArtifactModule>(
  kind: ArtifactKind,
  importer: () => Promise<T>
) {
  let cached: Promise<T> | undefined
  return {
    load(): Promise<T> {
      if (cached) return cached
      const attempt = loadArtifact(kind, importer)
      cached = attempt
      void attempt.catch(() => {
        if (cached === attempt) cached = undefined
      })
      return attempt
    },
    reset() {
      cached = undefined
    }
  }
}

const workspaceLoader = createArtifactLoader<WorkspaceModule>(
  'workspace',
  () => import('@salplabs/salp-wasm/workspace')
)
const worldLoader = createArtifactLoader<WorldModule>(
  'world',
  () => import('@salplabs/salp-wasm/world')
)

/**
 * Scripts the build engine runs in the worker, by name. bridge.'s Dash compiler
 * loads when a project that needs it is built.
 */
function registerBuildPrograms(): void {
  Object.assign(globalThis, {
    __salpPrograms: {
      dash: async (...run: Parameters<typeof import('../../../crates/dash/js/main').default>) =>
        (await import('../../../crates/dash/js/main')).default(...run)
    }
  })
}

/**
 * Build and language engine. The build worker and the language worker each
 * hold their own instance, so a build never blocks the editor; they share the
 * compiled module.
 */
export function loadWorkspaceWasm(): Promise<WorkspaceModule> {
  registerBuildPrograms()
  return workspaceLoader.load()
}

/** World / structure preview artifact. */
export function loadWorldWasm(): Promise<WorldModule> {
  return worldLoader.load()
}

/** Test helper — clear memoized promises between suites. */
export async function resetWasmArtifactLoaders(): Promise<void> {
  await resetBedrockDataShare({ clearCache: true })
  await deleteDurableCache(WASM_ASSET_CACHE)
  workspaceLoader.reset()
  worldLoader.reset()
}
