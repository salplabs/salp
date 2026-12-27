import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import {
  resetBuildWasmPrefetchForTests,
  scheduleIdleBuildWasmPrefetch,
  shouldSkipBuildWasmPrefetch,
  takePrefetchedBuildWorker
} from './buildWasmPrefetch'

// Fake workers answer every message; the share has its own tests.
vi.mock('./wasmModuleShare', () => ({ shareWorkspaceWasmWithWorker: vi.fn() }))

type WarmRequest = Extract<WorkerRequest, { type: 'warm' }>

class FakeWorker {
  static instances: FakeWorker[] = []
  /** Read when the warm timeout fires (class fields would shadow a prototype write). */
  static warmDelayMs = 5
  static failWarm = false
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  listeners = new Map<string, Set<(event: MessageEvent<WorkerMessage> | ErrorEvent) => void>>()
  posts: WorkerRequest[] = []
  terminate = vi.fn()

  constructor() {
    FakeWorker.instances.push(this)
  }

  addEventListener(
    type: string,
    listener: (event: MessageEvent<WorkerMessage> | ErrorEvent) => void
  ) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(
    type: string,
    listener: (event: MessageEvent<WorkerMessage> | ErrorEvent) => void
  ) {
    this.listeners.get(type)?.delete(listener)
  }

  postMessage(message: WorkerRequest) {
    this.posts.push(message)
    if (message.type !== 'warm') return
    const request = message as WarmRequest
    const delayMs = FakeWorker.warmDelayMs
    queueMicrotask(() => {
      setTimeout(() => {
        if (FakeWorker.failWarm) {
          const event = { message: 'warm failed' } as ErrorEvent
          for (const listener of this.listeners.get('error') ?? []) listener(event)
          this.onerror?.(event)
          return
        }
        const reply = {
          type: 'warmed',
          requestId: request.requestId,
          elapsedMs: delayMs
        } satisfies WorkerMessage
        const event = { data: reply } as MessageEvent<WorkerMessage>
        for (const listener of this.listeners.get('message') ?? []) listener(event)
        this.onmessage?.(event)
      }, delayMs)
    })
  }
}

describe('buildWasmPrefetch', () => {
  beforeEach(() => {
    FakeWorker.instances = []
    FakeWorker.warmDelayMs = 5
    FakeWorker.failWarm = false
    resetBuildWasmPrefetchForTests()
    vi.stubGlobal('Worker', FakeWorker)
  })

  afterEach(() => {
    resetBuildWasmPrefetchForTests()
    FakeWorker.warmDelayMs = 5
    FakeWorker.failWarm = false
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('skips by default under the Vitest harness', () => {
    expect(shouldSkipBuildWasmPrefetch()).toBe(true)
    scheduleIdleBuildWasmPrefetch()
    expect(FakeWorker.instances).toHaveLength(0)
  })

  it('honors SALP_SKIP_BUILD_WASM_PREFETCH without force', () => {
    vi.stubEnv('VITEST', undefined)
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SALP_SKIP_BUILD_WASM_PREFETCH', undefined)
    expect(shouldSkipBuildWasmPrefetch()).toBe(false)
    vi.stubEnv('SALP_SKIP_BUILD_WASM_PREFETCH', '1')
    expect(shouldSkipBuildWasmPrefetch()).toBe(true)
    const idle = vi.fn()
    vi.stubGlobal('requestIdleCallback', idle)
    scheduleIdleBuildWasmPrefetch()
    expect(idle).not.toHaveBeenCalled()
  })

  it.each([
    ['Data Saver', { saveData: true }],
    ['a 2g connection', { effectiveType: '2g' }],
    ['a slow-2g connection', { effectiveType: 'slow-2g' }]
  ])('does not prefetch ~15MB on %s even when forced', (_label, connection) => {
    vi.stubGlobal('navigator', { connection })
    expect(shouldSkipBuildWasmPrefetch({ force: true })).toBe(true)
    scheduleIdleBuildWasmPrefetch({ force: true })
    expect(FakeWorker.instances).toHaveLength(0)
  })

  it('warms a build worker on idle and hands it to Open Folder', async () => {
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      queueMicrotask(callback)
      return 1
    })
    vi.stubGlobal('cancelIdleCallback', vi.fn())

    scheduleIdleBuildWasmPrefetch({ force: true, idleTimeoutMs: 10 })
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1))
    const warmed = FakeWorker.instances[0]!
    await vi.waitFor(() => expect(warmed.posts.some(message => message.type === 'warm')).toBe(true))
    await vi.waitFor(() => expect(warmed.posts).toHaveLength(1))

    const claimed = await takePrefetchedBuildWorker()
    expect(claimed).toBe(warmed)
    expect(await takePrefetchedBuildWorker()).toBeNull()
  })

  it('cancels a pending idle callback so cold Open Folder is not delayed', async () => {
    const cancel = vi.fn()
    vi.stubGlobal('requestIdleCallback', () => 42)
    vi.stubGlobal('cancelIdleCallback', cancel)

    scheduleIdleBuildWasmPrefetch({ force: true })
    expect(FakeWorker.instances).toHaveLength(0)
    expect(await takePrefetchedBuildWorker()).toBeNull()
    expect(cancel).toHaveBeenCalledWith(42)
  })

  it('claims synchronously so concurrent takes cannot both receive the same Worker', async () => {
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      queueMicrotask(callback)
      return 1
    })
    vi.useFakeTimers()
    scheduleIdleBuildWasmPrefetch({ force: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeWorker.instances).toHaveLength(1)
    let claimed: Worker | null | undefined
    const first = takePrefetchedBuildWorker().then(worker => {
      claimed = worker
    })
    expect(await takePrefetchedBuildWorker()).toBeNull()
    await vi.advanceTimersByTimeAsync(FakeWorker.warmDelayMs - 1)
    expect(claimed).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await first
    expect(claimed).toBe(FakeWorker.instances[0])
    expect(await takePrefetchedBuildWorker()).toBeNull()
  })

  it('returns null for a failed warm without handing out the terminated worker', async () => {
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      queueMicrotask(callback)
      return 1
    })
    FakeWorker.failWarm = true
    scheduleIdleBuildWasmPrefetch({ force: true })
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1))
    const claimed = await takePrefetchedBuildWorker()
    expect(claimed).toBeNull()
    expect(FakeWorker.instances[0]!.terminate).toHaveBeenCalled()
  })
})
