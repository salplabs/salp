import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
/// <reference lib="webworker" />

/**
 * Browser build worker: open/apply/build/cancel/close over Slice B messages.
 * Pack builds run here (not on the UI thread). Output publication uses the
 * Rust commit permit; the worker only coordinates authorization and draining.
 *
 * Session mutations go through WASM `dispatch` + the generated service client
 * (`OpenSession` / `PrepareSession` / `CommitSession`).
 *
 * Cancellation is a control-plane message: it is never queued behind an active
 * build. During computation the worker may be terminated after cancel; once
 * commit begins, close drains writes/rollback instead of abandoning publication.
 *
 * FSA recovery limits: the File System Access backend cannot claim crash-atomic
 * multi-file transactions. A mid-commit crash may leave a partial pack on disk;
 * rollback is best-effort within the same JS heap and is reported as
 * recovery-failed when restore cannot complete.
 */

import { isBedrockDataMessage } from './bedrockDataShare'
import {
  createBrowserServiceClientFromModule,
  registerBrowserProjectRoot,
  type WasmServiceModule
} from './browserWasmService'
import { assertPhase } from '@salplabs/task-queue'
import { assertProtocol, hostErrorFromUnknown, type HostError } from './protocol'
import type { ServiceClient } from './serviceClient'
import { loadWorkspaceWasm } from './wasmArtifacts'
import { reportWorkerPanics } from './workerPanic'
import { fromWorkerRoot, type WorkerRoot } from './workerRoots'
import { trackDrafts, type DraftEdit } from './sessionChanges'
import type { BuildStats, CommitPermit, SessionChange } from '@salplabs/protocol'

reportWorkerPanics()

/** Browser build worker compute/commit phase. */
type BuildWorkerPhase = 'idle' | 'computing' | 'authorizing' | 'committing'

function beginCompute(current: BuildWorkerPhase): BuildWorkerPhase {
  assertPhase(current, ['idle'] as const, 'beginCompute')
  return 'computing'
}

function beginAuthorize(current: BuildWorkerPhase): BuildWorkerPhase {
  assertPhase(current, ['computing'] as const, 'beginAuthorize')
  return 'authorizing'
}

function beginCommit(current: BuildWorkerPhase): BuildWorkerPhase {
  assertPhase(current, ['authorizing'] as const, 'beginCommit')
  return 'committing'
}

function isPublishing(current: BuildWorkerPhase): boolean {
  return current === 'authorizing' || current === 'committing'
}

function isComputing(current: BuildWorkerPhase): boolean {
  return current === 'computing'
}

type SalpWasmModule = Awaited<ReturnType<typeof loadWorkspaceWasm>> & WasmServiceModule

type OpenRequest = Extract<WorkerRequest, { type: 'open' }> & {
  root?: WorkerRoot
}

type Incoming = (WorkerRequest | OpenRequest) & { root?: WorkerRoot }

let wasmPromise: Promise<SalpWasmModule> | null = null
let serviceClient: ServiceClient | null = null
let sessionId: string | null = null
let rootPath: string | null = null
let revision = 0
/** The text of every draft that the session has, so that the page only sends what is new. */
const drafts = new Map<string, SessionChange>()
let phase: BuildWorkerPhase = 'idle'
let closed = false
let cancelled = false
/** Set when an apply arrives during computation; denies the post-prepare permit. */
let publicationInvalidated = false
let requestQueue = Promise.resolve()
let authorization: {
  requestId: number
  permit: CommitPermit
  resolve: (granted: boolean) => void
} | null = null

async function loadWasm(): Promise<SalpWasmModule> {
  if (!wasmPromise) {
    wasmPromise = loadWorkspaceWasm().then(mod => {
      assertProtocol(mod.protocolInfo(), ['build', 'binary-overlays'])
      const serviceMod = mod as SalpWasmModule
      if (typeof serviceMod.dispatch !== 'function') {
        throw new Error('Build WASM artifact is missing dispatch(bytes)')
      }
      serviceClient = createBrowserServiceClientFromModule(serviceMod)
      return serviceMod
    })
  }
  return wasmPromise
}

function requireServiceClient(): ServiceClient {
  if (!serviceClient) throw new Error('Build WASM is not loaded')
  return serviceClient
}

function post(message: WorkerMessage): void {
  self.postMessage(message)
}

function hostError(error: unknown, fallback: HostError['code'] = 'internal'): HostError {
  return hostErrorFromUnknown(error, fallback)
}

function requireSession(): string {
  if (!sessionId || closed)
    throw Object.assign(new Error('Build session is not open'), { code: 'closed' })
  return sessionId
}

/** The change with the whole text, which is what the session reads. */
function withWholeText(change: SessionChange | DraftEdit): SessionChange {
  if (typeof change === 'string' || !('edit' in change)) return change
  const { path, kind, edit } = change
  const draft = drafts.get(path)
  if (typeof draft !== 'object' || draft.source === undefined)
    throw new Error(`There is no draft of ${path} to edit`)
  const { source } = draft
  return { path, kind, source: source.slice(0, edit.from) + edit.insert + source.slice(edit.to) }
}

function handleCancel(request: Extract<WorkerRequest, { type: 'cancel' }>): void {
  const requestId = request.requestId
  if (sessionId && request.session === sessionId) {
    cancelled = true
    void requireServiceClient().request({
      domain: 'build',
      request: { type: 'cancelSession', sessionId }
    })
    post({ type: 'cancelled', requestId, session: request.session })
    return
  }
  post({
    type: 'error',
    requestId,
    error: {
      code: 'stale-revision',
      message: 'Cancel targeted an unknown build session',
      paths: [],
      causes: []
    }
  })
}

/**
 * Release a prepared build that will not be published. Rust holds its session
 * in "permit requested" until then and would reject the edit that superseded
 * the build. Unpublished outputs carry over into the next prepare.
 */
async function abandonPrepared(activeSession: string): Promise<void> {
  try {
    await requireServiceClient().request({
      domain: 'build',
      request: { type: 'abandonPrepared', sessionId: activeSession }
    })
  } catch (error) {
    // A closed or disposed session has nothing left to release.
    if (hostErrorFromUnknown(error).code !== 'closed') throw error
  }
}

async function runPreparedBuild(
  activeSession: string,
  requestId: number,
  options: { tracked?: boolean; full?: boolean },
  progress: (phase: string) => void
): Promise<{ stats: BuildStats; permit: CommitPermit }> {
  const assertCurrent = () => {
    if (cancelled || closed || publicationInvalidated) {
      throw Object.assign(
        new Error(
          `stale commit permit for session \`${activeSession}\` revision ${prepared.permit.revision}`
        ),
        { code: cancelled ? 'cancelled' : closed ? 'closed' : 'stale-revision' }
      )
    }
  }

  progress('build-prepare')
  const prepared = await requireServiceClient().request({
    domain: 'build',
    request: { type: 'prepareSession', sessionId: activeSession, ...options }
  })
  revision = prepared.stats.inputRevision
  try {
    assertCurrent()
    phase = beginAuthorize(phase)
    const granted = await new Promise<boolean>(resolve => {
      authorization = { requestId, permit: prepared.permit, resolve }
      post({ type: 'prepared', requestId, permit: prepared.permit })
    })
    if (!granted)
      throw Object.assign(new Error('Publication was superseded'), { code: 'stale-revision' })
    assertCurrent()
  } catch (error) {
    await abandonPrepared(activeSession)
    throw error
  }
  phase = beginCommit(phase)
  progress('output-commit')
  const stats = await requireServiceClient().request({
    domain: 'build',
    request: { type: 'commitSession', sessionId: activeSession, permit: prepared.permit }
  })
  revision = stats.inputRevision
  return { stats, permit: prepared.permit }
}

async function dispatch(request: Incoming): Promise<void> {
  const requestId = request.requestId
  try {
    switch (request.type) {
      case 'warm': {
        // Idle prefetch: compile/load build WASM (+ Bedrock init) before Open Folder.
        const started = performance.now()
        await loadWasm()
        post({ type: 'warmed', requestId, elapsedMs: performance.now() - started })
        return
      }
      case 'open': {
        if (!request.root) {
          throw Object.assign(new Error('Build worker open requires a directory handle'), {
            code: 'invalid-input'
          })
        }
        const [wasm, root] = await Promise.all([loadWasm(), fromWorkerRoot(request.root)])
        if (sessionId) {
          try {
            await requireServiceClient().request({
              domain: 'build',
              request: { type: 'disposeSession', sessionId }
            })
          } catch {
            /* release prior session */
          }
        }
        closed = false
        cancelled = false
        phase = 'idle'
        publicationInvalidated = false
        revision = 0
        drafts.clear()
        rootPath = request.projectId || 'browser-project'
        registerBrowserProjectRoot(wasm, rootPath, root)
        const opened = await requireServiceClient().request({
          domain: 'build',
          request: {
            type: 'openSession',
            path: rootPath,
            options: request.options ?? {}
          }
        })
        sessionId = opened.sessionId
        post({
          type: 'opened',
          requestId,
          session: sessionId,
          revision
        })
        return
      }
      case 'apply': {
        const active = requireSession()
        if (request.session !== active) {
          throw Object.assign(new Error('Wrong build session'), { code: 'stale-revision' })
        }
        if (isPublishing(phase)) {
          throw Object.assign(
            new Error('Cannot apply source changes while output commit is in progress'),
            { code: 'commit-failed' }
          )
        }
        if (request.expectedRevision !== undefined && request.expectedRevision !== revision) {
          throw Object.assign(
            new Error(
              `stale commit permit for session \`${request.session}\` revision ${request.expectedRevision}`
            ),
            { code: 'stale-revision' }
          )
        }
        post({ type: 'progress', requestId, progress: { phase: 'changes-start' } })
        const changes = request.changes.map(withWholeText)
        const result = await requireServiceClient().request({
          domain: 'build',
          request: { type: 'applyChanges', sessionId: active, changes }
        })
        // The page does the same with the reply, so both always have the same drafts.
        trackDrafts(
          drafts,
          changes.map(change =>
            typeof change === 'string' || !change.bytes
              ? change
              : { path: change.path, kind: change.kind }
          )
        )
        revision = result.revision
        post({ type: 'progress', requestId, progress: { phase: 'changes-complete' } })
        post({ type: 'applied', requestId, delta: result })
        return
      }
      case 'build': {
        const active = requireSession()
        cancelled = false
        publicationInvalidated = false
        if (request.session !== active || request.revision !== revision) {
          throw Object.assign(
            new Error(
              request.session !== active
                ? 'Wrong build session'
                : `stale commit permit for session \`${active}\` revision ${request.revision}`
            ),
            { code: 'stale-revision' }
          )
        }
        phase = beginCompute(phase)
        try {
          const { stats, permit } = await runPreparedBuild(
            active,
            requestId,
            { tracked: request.tracked, full: request.full },
            progressPhase => {
              post({ type: 'progress', requestId, progress: { phase: progressPhase } })
            }
          )
          post({ type: 'built', requestId, stats, permit })
        } finally {
          phase = 'idle'
        }
        return
      }
      case 'setMode': {
        const active = requireSession()
        if (request.session !== active)
          throw Object.assign(new Error('Wrong build session'), { code: 'stale-revision' })
        await requireServiceClient().request({
          domain: 'build',
          request: { type: 'setMode', sessionId: active, mode: request.mode }
        })
        post({ type: 'modeSet', requestId })
        return
      }
      case 'configure': {
        const active = requireSession()
        if (request.session !== active)
          throw Object.assign(new Error('Wrong build session'), { code: 'stale-revision' })
        await requireServiceClient().request({
          domain: 'build',
          request: { type: 'setProfile', sessionId: active, ...request.configuration }
        })
        post({ type: 'configured', requestId })
        return
      }
      case 'export': {
        const active = requireSession()
        if (request.session !== active)
          throw Object.assign(new Error('Wrong build session'), { code: 'stale-revision' })
        const { type: _type, ...result } = await requireServiceClient().request({
          domain: 'build',
          request: { type: 'export', ...request.request, path: rootPath ?? '', sessionId: active }
        })
        post({ type: 'exported', requestId, result })
        return
      }
      case 'dependencyGraph': {
        const active = requireSession()
        if (request.session !== active)
          throw Object.assign(new Error('Wrong build session'), { code: 'stale-revision' })
        const { type: _type, ...graph } = await requireServiceClient().request({
          domain: 'build',
          request: { type: 'dependencyGraph', sessionId: active }
        })
        post({ type: 'dependencyGraph', requestId, graph })
        return
      }
      case 'lint': {
        requireSession()
        // The build artifact lints project setup and plugin rules over the
        // registered directory handle; overlays carry unsaved editor text.
        const report = await requireServiceClient().request({
          domain: 'lint',
          request: { type: 'run', ...request.lint, rootPath: rootPath! }
        })
        const { type: _type, ...payload } = report
        post({ type: 'linted', requestId, report: payload })
        return
      }
      case 'authorize':
        return
      case 'cancel': {
        handleCancel(request)
        return
      }
      case 'close': {
        await closeSession(request)
        return
      }
    }
  } catch (error) {
    post({
      type: 'error',
      requestId,
      error: hostError(error),
      revision: sessionId ? revision : undefined
    })
  }
}

async function closeSession(request: Extract<Incoming, { type: 'close' }>): Promise<void> {
  closed = true
  // Interrupt computation; once committing, drain writes/rollback instead of
  // abandoning output mutation mid-write.
  if (phase !== 'committing' && sessionId) {
    cancelled = true
    void requireServiceClient().request({
      domain: 'build',
      request: { type: 'cancelSession', sessionId }
    })
  }
  const failures: unknown[] = []
  if (sessionId && request.session === sessionId) {
    // Skip flush while a compute is still running — the client will terminate
    // the worker after this ack. Flush only when idle or after commit drains.
    if (!isComputing(phase)) {
      try {
        await requireServiceClient().request({
          domain: 'build',
          request: { type: 'flushSession', sessionId }
        })
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await requireServiceClient().request({
        domain: 'build',
        request: { type: 'disposeSession', sessionId }
      })
    } catch (error) {
      failures.push(error)
    } finally {
      sessionId = null
      rootPath = null
      phase = 'idle'
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Could not close build worker')
  post({ type: 'closed', requestId: request.requestId, session: request.session })
}

self.onmessage = (event: MessageEvent<Incoming>) => {
  // Main-thread catalog share also fires `onmessage` (receiver uses addEventListener).
  if (isBedrockDataMessage(event.data)) return
  const request = event.data
  if (request.type === 'authorize') {
    const pending = authorization
    if (
      pending &&
      pending.requestId === request.requestId &&
      pending.permit.session === request.session &&
      pending.permit.revision === request.revision
    ) {
      authorization = null
      pending.resolve(request.granted)
    }
    return
  }
  // Control plane: cancel never waits behind computation.
  if (request.type === 'cancel') {
    handleCancel(request)
    return
  }
  // Close during computation must not sit behind the build queue (infinite
  // scripts never finish). During commit, queue close so writes can drain.
  if (request.type === 'close') {
    if (isPublishing(phase)) {
      requestQueue = requestQueue.then(() => dispatch(request)).catch(() => undefined)
      return
    }
    void closeSession(request).catch(error =>
      post({ type: 'error', requestId: request.requestId, error: hostError(error) })
    )
    return
  }
  // Edits during computation invalidate the pending publication without racing
  // the in-flight WASM prepare (queued apply runs after the build settles).
  // Authorization still precedes output mutation.
  if (request.type === 'apply' && (isComputing(phase) || phase === 'authorizing')) {
    publicationInvalidated = true
  }
  requestQueue = requestQueue.then(() => dispatch(request)).catch(() => undefined)
}
