import { nameDataServer } from './bedrockDataShare'
import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { shareWorkspaceWasmWithWorker } from './wasmModuleShare'
/**
 * Idle-prefetch the browser build worker so Open Folder does not pay the
 * cold ~20 MB WASM compile on the critical path.
 *
 * After the Library/shell catalog is interactive, schedule a background warm
 * of `loadWorkspaceWasm` inside `projectSession.worker`. Open Project claims the
 * prewarmed worker when available.
 *
 * Skipped in Vitest / NODE_ENV=test and when `SALP_SKIP_BUILD_WASM_PREFETCH=1`
 * so unit tests stay deterministic. Desktop (Tauri) does not use this path.
 *
 * Note: this still fetches Bedrock data once inside the worker. Sharing those
 * bytes across workers is intentionally out of scope here.
 */

export type BuildWasmPrefetchOptions = {
  /** Bypass the test-env skip (unit tests that exercise the scheduler). */
  force?: boolean
  /** Idle timeout before the warm must start (ms). */
  idleTimeoutMs?: number
}

type PrefetchPool = {
  worker: Worker
  ready: Promise<boolean>
}

let scheduled: ReturnType<typeof setTimeout> | number | null = null
let cancelIdle: (() => void) | null = null
let pool: PrefetchPool | null = null
let nextWarmId = 1
/** One-shot: after a claimed warm fails, allow a single idle reschedule. */
let warmFailureRescheduleUsed = false

function envRecord(): Record<string, string | undefined> | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
}

/** Data Saver or a 2G-class connection: do not spend ~29 MB (5.7 MB with Brotli) on speculative work. */
function isConstrainedConnection(): boolean {
  const connection = (
    globalThis as {
      navigator?: { connection?: { saveData?: boolean; effectiveType?: string } }
    }
  ).navigator?.connection
  return (
    !!connection &&
    (connection.saveData === true || /(^|-)2g$/.test(connection.effectiveType ?? ''))
  )
}

/** True when idle prefetch must not run (tests, explicit opt-out, no Workers, constrained network). */
export function shouldSkipBuildWasmPrefetch(options?: BuildWasmPrefetchOptions): boolean {
  if (typeof Worker === 'undefined' || isConstrainedConnection()) return true
  if (options?.force) return false
  const env = envRecord()
  if (env?.SALP_SKIP_BUILD_WASM_PREFETCH === '1') return true
  if (env?.VITEST || env?.NODE_ENV === 'test') return true
  return false
}

function clearScheduledIdle(): void {
  cancelIdle?.()
  cancelIdle = null
  if (scheduled != null) {
    clearTimeout(scheduled as ReturnType<typeof setTimeout>)
    scheduled = null
  }
}

export function createBuildWorker(): Worker {
  const worker = new Worker(new URL('./projectSession.worker.ts', import.meta.url), {
    type: 'module'
  })
  nameDataServer(worker)
  shareWorkspaceWasmWithWorker(worker)
  return worker
}

function warmWorker(worker: Worker): Promise<boolean> {
  const requestId = nextWarmId++
  return new Promise(resolve => {
    const onMessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data
      if (message.requestId !== requestId) return
      if (message.type === 'warmed' || message.type === 'error') {
        worker.removeEventListener('message', onMessage)
        worker.removeEventListener('error', onError)
        resolve(message.type === 'warmed')
      }
    }
    const onError = () => {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      resolve(false)
    }
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    try {
      worker.postMessage({ type: 'warm', requestId } satisfies WorkerRequest)
    } catch {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      resolve(false)
    }
  })
}

function beginPrefetch(): PrefetchPool {
  if (pool) return pool
  const worker = createBuildWorker()
  const ready = warmWorker(worker).then(ok => {
    if (!ok) {
      try {
        worker.terminate()
      } catch {
        /* ignore */
      }
      if (pool?.worker === worker) pool = null
    }
    return ok
  })
  pool = { worker, ready }
  return pool
}

/**
 * After the shell/catalog is interactive, warm the build worker during idle
 * time without blocking first paint / TTFI.
 */
export function scheduleIdleBuildWasmPrefetch(options?: BuildWasmPrefetchOptions): void {
  if (shouldSkipBuildWasmPrefetch(options)) return
  if (pool || scheduled != null || cancelIdle) return

  const start = () => {
    scheduled = null
    cancelIdle = null
    beginPrefetch()
  }

  const idle = globalThis as typeof globalThis & {
    requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number
    cancelIdleCallback?: (handle: number) => void
  }
  if (typeof idle.requestIdleCallback === 'function') {
    const handle = idle.requestIdleCallback(start, { timeout: options?.idleTimeoutMs ?? 2500 })
    cancelIdle = () => idle.cancelIdleCallback?.(handle)
    return
  }
  scheduled = setTimeout(start, 0)
}

/**
 * Claim a prewarmed build worker for Open Folder / open session.
 * Returns null when none is ready and no warm is in flight (caller spawns cold).
 * If a warm is in flight, waits for it so Open Folder reuses that worker.
 *
 * Claims synchronously (`pool = null`) before awaiting `ready` so concurrent
 * callers cannot both receive the same Worker.
 */
export async function takePrefetchedBuildWorker(): Promise<Worker | null> {
  clearScheduledIdle()
  if (!pool) return null
  const current = pool
  // Claim before await — second waiter sees null and spawns cold.
  pool = null
  const ok = await current.ready
  if (!ok) {
    // Optional one-shot reschedule so a later idle can warm again.
    if (!warmFailureRescheduleUsed) {
      warmFailureRescheduleUsed = true
      scheduleIdleBuildWasmPrefetch()
    }
    return null
  }
  return current.worker
}

/** Test helper — drop scheduled/in-flight prefetch state between suites. */
export function resetBuildWasmPrefetchForTests(): void {
  clearScheduledIdle()
  if (pool) {
    try {
      pool.worker.terminate()
    } catch {
      /* ignore */
    }
    pool = null
  }
  nextWarmId = 1
  warmFailureRescheduleUsed = false
}
