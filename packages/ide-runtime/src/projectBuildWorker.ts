import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { deliverBedrockDataToWorker } from './bedrockDataShare'
import { captureSessionChanges } from './sessionChanges'
import { HostFailure, hostErrorFromUnknown } from './protocol'
import { workerPanicMessage } from './workerPanic'
import type { BuildOptions, BuildStats, LintReport, ProjectSession, SourceDelta } from './contracts'
import type { SessionChange } from '@salpland/protocol'
import {
  beginOwnershipClose,
  createGenerationGate,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork,
  type OwnershipState
} from '@salpland/task-queue'
import { ownProjectSession } from './sessionLifecycle'
import { createBuildWorker, takePrefetchedBuildWorker } from './buildWasmPrefetch'
import { toWorkerRoot, type WorkerRoot } from './workerRoots'

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  onProgress?: (phase: string) => void
  epoch: number
}
type ClientRequest = WorkerRequest extends infer R
  ? R extends WorkerRequest
    ? Omit<R, 'requestId'> & { root?: WorkerRoot }
    : never
  : never

/** The UI grants publication before the worker is allowed to write outputs. */
export async function openWorkerProjectSession(
  root: FileSystemDirectoryHandle,
  options?: BuildOptions & { lazy?: boolean }
): Promise<ProjectSession> {
  let worker: Worker | null = null
  const pending = new Map<number, Pending>()
  const overlays = new Map<string, SessionChange>()
  let nextId = 1
  let sessionId = ''
  let revision = 0
  let ownership: OwnershipState = initialOwnership()
  const generations = createGenerationGate()
  const buildEpochs: number[] = []
  let workerPhase: 'idle' | 'computing' | 'committing' = 'idle'
  // A lazy reopen after a hard cancel keeps the mode the session switched to.
  let openOptions = options

  function failure(code: 'closed' | 'cancelled', message: string) {
    return new HostFailure({ code, message, paths: [], causes: [] })
  }

  function terminate(error: unknown) {
    const previous = worker
    worker = null
    let cleanup: AggregateError | undefined
    try {
      previous?.terminate()
    } catch (cause) {
      cleanup = new AggregateError([error, cause], 'Build worker cleanup failed')
    }
    workerPhase = 'idle'
    for (const request of pending.values()) request.reject(cleanup ?? error)
    pending.clear()
    return cleanup
  }

  function attach(current: Worker) {
    worker = current
    // Share catalog bytes from the main-thread cache (transferable); worker WASM init stays local.
    deliverBedrockDataToWorker(current)
    current.onmessage = (event: MessageEvent<WorkerMessage>) => {
      if (worker !== current) return
      const panic = workerPanicMessage(event.data)
      if (panic !== undefined) {
        terminate(new HostFailure(hostErrorFromUnknown(`Build worker panicked: ${panic}`)))
        return
      }
      const message = event.data
      // Prefetch `warmed` replies have no pending slot — ignore them.
      if (message.type === 'warmed') return
      const request = pending.get(message.requestId)
      if (!request) return
      switch (message.type) {
        case 'progress':
          request.onProgress?.(message.progress.phase)
          return
        case 'prepared': {
          revision = message.permit.revision
          const granted =
            ownershipAcceptsWork(ownership) &&
            generations.isCurrent(request.epoch) &&
            message.permit.session === sessionId
          // Set before sending: disposal can no longer terminate the worker,
          // even if the worker's progress event has not reached us yet.
          if (granted) workerPhase = 'committing'
          try {
            current.postMessage({
              type: 'authorize',
              requestId: message.requestId,
              session: message.permit.session,
              revision,
              granted
            } satisfies WorkerRequest)
          } catch (error) {
            terminate(error)
          }
          return
        }
        case 'opened':
          sessionId = message.session
          revision = message.revision
          workerPhase = 'idle'
          request.resolve(message)
          break
        case 'applied':
          revision = message.delta.revision
          request.resolve(message.delta)
          break
        case 'built':
          revision = message.stats.inputRevision
          workerPhase = 'idle'
          request.resolve(message.stats)
          break
        case 'dependencyGraph':
          request.resolve(message.graph)
          break
        case 'exported':
          request.resolve(message.result)
          break
        case 'modeSet':
        case 'configured':
          request.resolve(undefined)
          break
        case 'linted':
          request.resolve(message.report)
          break
        case 'error':
          if (message.revision !== undefined) revision = message.revision
          workerPhase = 'idle'
          request.reject(new HostFailure(message.error))
          break
        case 'cancelled':
        case 'closed':
          request.resolve(undefined)
          break
      }
      pending.delete(message.requestId)
    }
    current.onerror = event => {
      if (worker === current)
        terminate(new HostFailure(hostErrorFromUnknown(event.message || 'Build worker crashed')))
    }
    current.onmessageerror = () => {
      if (worker === current) terminate(new Error('Build worker response could not be decoded'))
    }
  }

  function spawn() {
    attach(createBuildWorker())
  }

  function call<T>(
    body: ClientRequest,
    onProgress?: (phase: string) => void,
    operationEpoch = generations.generation
  ): Promise<T> {
    if (!ownershipAcceptsWork(ownership) || !worker)
      return Promise.reject(failure('closed', 'Project session is closed'))
    const requestId = nextId++
    return new Promise<T>((resolve, reject) => {
      pending.set(requestId, {
        resolve: value => resolve(value as T),
        reject,
        onProgress,
        epoch: operationEpoch
      })
      try {
        worker!.postMessage({ ...body, requestId })
      } catch (error) {
        pending.delete(requestId)
        reject(new HostFailure(hostErrorFromUnknown(error)))
      }
    })
  }

  // Operations are serialized by ownProjectSession. Reopen lazily after a hard
  // computation cancel, replaying only acknowledged unsaved source overlays.
  async function ensureWorker() {
    if (!ownershipAcceptsWork(ownership)) throw failure('closed', 'Project session is closed')
    if (worker) return
    const prefetched = await takePrefetchedBuildWorker()
    if (prefetched) attach(prefetched)
    else spawn()
    try {
      await call({
        type: 'open',
        projectId: 'browser',
        options: openOptions,
        root: await toWorkerRoot(root)
      })
      // Replacing covers the build after this open; a later reopen must not repeat it.
      if (openOptions?.overwrite) {
        const { overwrite: _overwrite, ...kept } = openOptions
        openOptions = kept
      }
      if (overlays.size)
        await call({
          type: 'apply',
          session: sessionId,
          changes: [...overlays.values()],
          expectedRevision: revision
        })
    } catch (error) {
      throw terminate(error) ?? error
    }
  }

  if (!options?.lazy) await ensureWorker()
  const host: ProjectSession = {
    async exportSession(request) {
      await ensureWorker()
      return call<import('@salpland/protocol').ExportResult>({
        type: 'export',
        session: sessionId,
        request
      })
    },
    async dependencyGraph() {
      await ensureWorker()
      return call<import('@salpland/protocol').BuildDependencyGraph>({
        type: 'dependencyGraph',
        session: sessionId
      })
    },
    async build(progress, options) {
      const requestedEpoch = buildEpochs.shift()!
      await ensureWorker()
      workerPhase = 'computing'
      return call<BuildStats>(
        {
          type: 'build',
          session: sessionId,
          revision,
          tracked: options?.tracked,
          full: options?.full
        },
        progress,
        requestedEpoch
      )
    },
    async lint(options) {
      await ensureWorker()
      return call<LintReport>({ type: 'lint', lint: options })
    },
    async applyChanges(changes, progress) {
      const captured = captureSessionChanges(changes)
      if (!worker) {
        if (!ownershipAcceptsWork(ownership)) throw failure('closed', 'Project session is closed')
        for (const change of captured) {
          const path = typeof change === 'string' ? change : change.path
          const kind = typeof change === 'string' ? 'upsert' : (change.kind ?? 'upsert')
          if (kind === 'overlay' || kind === 'binary-overlay') overlays.set(path, change)
          else if (kind !== 'directory' && kind !== 'rescan') overlays.delete(path)
        }
        return { revision, changed: [] }
      }
      await ensureWorker()
      const result = await call<SourceDelta>(
        { type: 'apply', session: sessionId, changes: captured, expectedRevision: revision },
        progress
      )
      for (const change of captured) {
        const path = typeof change === 'string' ? change : change.path
        const kind = typeof change === 'string' ? 'upsert' : (change.kind ?? 'upsert')
        if (kind === 'overlay' || kind === 'binary-overlay') overlays.set(path, change)
        else if (kind !== 'directory' && kind !== 'rescan') overlays.delete(path)
      }
      return result
    },
    async setMode(mode) {
      if (!ownershipAcceptsWork(ownership)) throw failure('closed', 'Project session is closed')
      // Without a worker, the next lazy reopen opens in the new mode.
      if (worker) await call({ type: 'setMode', session: sessionId, mode })
      openOptions = { ...openOptions, mode }
    },
    async configure(configuration) {
      if (!ownershipAcceptsWork(ownership)) throw failure('closed', 'Project session is closed')
      if (worker) await call({ type: 'configure', session: sessionId, configuration })
      const { mode: _mode, overwrite: _overwrite, ...rest } = openOptions ?? {}
      openOptions = { ...rest, profile: configuration.profile, targets: configuration.targets }
      // Without a worker, the next lazy open replaces what this asked to.
      if (!worker && configuration.overwrite)
        openOptions = { ...openOptions, overwrite: configuration.overwrite }
    },
    async flushCache() {
      /* Cache persistence belongs to worker close. */
    },
    cancel() {
      generations.bump()
      if (workerPhase === 'computing') terminate(failure('cancelled', 'Salp build cancelled'))
      // Once granted, publication must finish or roll back; do not interrupt it.
    },
    async dispose() {
      if (ownership.phase !== 'open') return
      if (workerPhase === 'computing') {
        ownership = finishOwnershipClose(beginOwnershipClose(ownership))
        generations.dispose()
        const cleanup = terminate(failure('closed', 'Project session is closed'))
        if (cleanup) throw cleanup
        return
      }
      const errors: unknown[] = []
      try {
        if (worker) await call({ type: 'close', session: sessionId })
      } catch (error) {
        errors.push(error)
      } finally {
        ownership = finishOwnershipClose(beginOwnershipClose(ownership))
        generations.dispose()
        const cleanup = terminate(failure('closed', 'Project session is closed'))
        if (cleanup) errors.push(cleanup)
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length) throw new AggregateError(errors, 'Project session cleanup failed')
    }
  }
  const owned = ownProjectSession(host, () => {
    generations.bump()
  })
  return {
    ...owned,
    build(progress, options) {
      buildEpochs.push(generations.generation)
      return owned.build(progress, options)
    },
    applyChanges(changes, progress) {
      const savedChanges = options?.savedOnly
        ? changes.filter(
            change =>
              typeof change === 'string' ||
              !['overlay', 'binary-overlay', 'overlay-remove'].includes(change.kind ?? 'upsert')
          )
        : changes
      // A draft does not change the saved revision and must not revoke an
      // otherwise valid publication while the worker is compiling saved files.
      if (options?.savedOnly && !savedChanges.length) {
        return ownershipAcceptsWork(ownership)
          ? Promise.resolve({ revision, changed: [] })
          : Promise.reject(failure('closed', 'Project session is closed'))
      }
      return owned.applyChanges(savedChanges, progress)
    }
  }
}
