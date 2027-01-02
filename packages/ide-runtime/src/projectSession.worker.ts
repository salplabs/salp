/// <reference lib="webworker" />

import type { BuildPermitRequest, BuildRequest, SessionChange } from '@salplabs/protocol'
import { SerialQueue } from '@salplabs/task-queue'
import { isBedrockDataMessage } from './bedrockDataShare'
import {
  createBrowserServiceClientFromModule,
  registerBrowserProjectRoot,
  type WasmServiceModule
} from './browserWasmService'
import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { assertProtocol, hostErrorFromUnknown } from './protocol'
import { servicePayload } from './serviceClient'
import { trackDrafts, type DraftEdit } from './sessionChanges'
import { loadWorkspaceWasm } from './wasmArtifacts'
import { reportWorkerPanics } from './workerPanic'
import { fromWorkerRoot, type WorkerRoot } from './workerRoots'

reportWorkerPanics()

type Incoming = WorkerRequest & { root?: WorkerRoot }

type Build = {
  requestId: number
  phase:
    | 'computing'
    | { publication: BuildPermitRequest; authorize: (granted: boolean) => void }
    | 'committing'
  invalid?: 'cancelled' | 'stale-revision'
}

type Session = {
  host: Awaited<ReturnType<typeof loadHost>>
  id: string
  rootPath: string
  revision: number
  drafts: Map<string, SessionChange>
  build?: Build
}

const queue = new SerialQueue({ defer: true })
let loading: ReturnType<typeof loadHost> | undefined
let session: Session | undefined

async function loadHost() {
  const wasm = await loadWorkspaceWasm()
  assertProtocol(wasm.protocolInfo(), ['build', 'binary-overlays'])
  const mod = wasm as typeof wasm & WasmServiceModule
  if (typeof mod.dispatch !== 'function')
    throw new Error('Build WASM artifact is missing dispatch(bytes)')
  const client = createBrowserServiceClientFromModule(mod)
  return {
    mod,
    client,
    build: <R extends BuildRequest>(request: R) => client.request({ domain: 'build', request })
  }
}

function post(message: WorkerMessage): void {
  self.postMessage(message)
}

function stale(message: string) {
  return Object.assign(new Error(message), { code: 'stale-revision' })
}

function checkRevision(active: Session, expected: number) {
  if (active.revision !== expected)
    throw stale(`stale commit permit for session \`${active.id}\` revision ${expected}`)
}

async function open(request: Extract<Incoming, { type: 'open' }>) {
  if (!request.root)
    throw Object.assign(new Error('Build worker open requires a directory handle'), {
      code: 'invalid-input'
    })
  const [host, root] = await Promise.all([(loading ??= loadHost()), fromWorkerRoot(request.root)])
  if (session) {
    const previous = session
    session = undefined
    await previous.host
      .build({ type: 'disposeSession', sessionId: previous.id })
      .catch(() => undefined)
  }
  const rootPath = request.projectId || 'browser-project'
  registerBrowserProjectRoot(host.mod, rootPath, root)
  const { sessionId } = await host.build({
    type: 'openSession',
    path: rootPath,
    options: request.options ?? {}
  })
  session = { host, id: sessionId, rootPath, revision: 0, drafts: new Map() }
  post({ type: 'opened', requestId: request.requestId, session: sessionId, revision: 0 })
}

function wholeText(drafts: Session['drafts'], change: SessionChange | DraftEdit): SessionChange {
  if (typeof change === 'string' || !('edit' in change)) return change
  const { path, kind, edit } = change
  const draft = drafts.get(path)
  if (typeof draft !== 'object' || draft.source === undefined)
    throw new Error(`There is no draft of ${path} to edit`)
  const { source } = draft
  return { path, kind, source: source.slice(0, edit.from) + edit.insert + source.slice(edit.to) }
}

async function apply(active: Session, request: Extract<WorkerRequest, { type: 'apply' }>) {
  if (request.expectedRevision !== undefined) checkRevision(active, request.expectedRevision)
  const { requestId } = request
  post({ type: 'progress', requestId, progress: { phase: 'changes-start' } })
  const changes = request.changes.map(change => wholeText(active.drafts, change))
  const delta = await active.host.build({ type: 'applyChanges', sessionId: active.id, changes })
  // Only acknowledged text can be the base of a later splice. Binary data stays in Rust.
  trackDrafts(
    active.drafts,
    changes.map(change =>
      typeof change === 'string' || !change.bytes
        ? change
        : { path: change.path, kind: change.kind }
    )
  )
  active.revision = delta.revision
  post({ type: 'progress', requestId, progress: { phase: 'changes-complete' } })
  post({ type: 'applied', requestId, delta })
}

async function build(active: Session, request: Extract<WorkerRequest, { type: 'build' }>) {
  checkRevision(active, request.revision)
  const { requestId, tracked, full } = request
  const { host, id: sessionId } = active
  const attempt: Build = { requestId, phase: 'computing' }
  active.build = attempt
  try {
    post({ type: 'progress', requestId, progress: { phase: 'build-prepare' } })
    const prepared = await host.build({ type: 'prepareSession', sessionId, tracked, full })
    const publication = { sessionId, permit: prepared.permit }
    const { permit } = publication
    active.revision = prepared.stats.inputRevision
    const checkPermit = () => {
      if (attempt.invalid || permit.revision !== active.revision) {
        throw Object.assign(
          new Error(`stale commit permit for session \`${sessionId}\` revision ${permit.revision}`),
          { code: attempt.invalid ?? 'stale-revision' }
        )
      }
    }
    try {
      checkPermit()
      const granted = await new Promise<boolean>(authorize => {
        attempt.phase = { publication, authorize }
        post({ type: 'prepared', requestId, session: sessionId, revision: active.revision })
      })
      checkPermit()
      if (!granted) throw stale('Publication was superseded')
    } catch (error) {
      // Rust retains the prepared outputs until released. The next edit needs the session back.
      try {
        await host.build({ type: 'abandonPrepared', ...publication })
      } catch (cleanup) {
        if (hostErrorFromUnknown(cleanup).code !== 'closed') throw cleanup
      }
      throw error
    }
    attempt.phase = 'committing'
    post({ type: 'progress', requestId, progress: { phase: 'output-commit' } })
    const stats = await host.build({ type: 'commitSession', ...publication })
    active.revision = stats.inputRevision
    post({ type: 'built', requestId, stats })
  } finally {
    active.build = undefined
  }
}

async function cancel(active: Session) {
  if (active.build) {
    active.build.invalid = 'cancelled'
    const { phase } = active.build
    if (typeof phase === 'object') phase.authorize(false)
  }
  await active.host.build({ type: 'cancelSession', sessionId: active.id })
}

async function close(request: Extract<WorkerRequest, { type: 'close' }>) {
  const active = session
  if (active && active.id === request.session) {
    session = undefined
    const failures: unknown[] = []
    const computing = active.build?.phase === 'computing'
    try {
      await cancel(active)
    } catch (error) {
      failures.push(error)
    }
    // A script may never finish. Only flush after computation has ended.
    if (!computing) {
      try {
        await active.host.build({ type: 'flushSession', sessionId: active.id })
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await active.host.build({ type: 'disposeSession', sessionId: active.id })
    } catch (error) {
      failures.push(error)
    }
    if (failures.length) throw new AggregateError(failures, 'Could not close build worker')
  }
  post({ type: 'closed', requestId: request.requestId, session: request.session })
}

async function dispatch(request: Exclude<Incoming, { type: 'authorize' }>) {
  const { requestId } = request
  try {
    switch (request.type) {
      case 'warm': {
        const started = performance.now()
        await (loading ??= loadHost())
        post({ type: 'warmed', requestId, elapsedMs: performance.now() - started })
        return
      }
      case 'open':
        await open(request)
        return
      case 'close':
        await close(request)
        return
      case 'cancel':
        if (!session || session.id !== request.session)
          throw stale('Cancel targeted an unknown build session')
        await cancel(session)
        post({ type: 'cancelled', requestId, session: request.session })
        return
    }

    const active = session
    if (!active?.id) throw Object.assign(new Error('Build session is not open'), { code: 'closed' })
    const { host, id: sessionId, rootPath } = active
    if ('session' in request && request.session !== sessionId) throw stale('Wrong build session')
    switch (request.type) {
      case 'apply':
        await apply(active, request)
        return
      case 'build':
        await build(active, request)
        return
      case 'setMode':
        await host.build({ type: 'setMode', sessionId, mode: request.mode })
        post({ type: 'modeSet', requestId })
        return
      case 'configure':
        await host.build({ type: 'setProfile', sessionId, ...request.configuration })
        post({ type: 'configured', requestId })
        return
      case 'export': {
        const result = await host.build({
          type: 'export',
          ...request.request,
          path: rootPath,
          sessionId
        })
        post({ type: 'exported', requestId, result: servicePayload(result) })
        return
      }
      case 'dependencyGraph': {
        const graph = await host.build({ type: 'dependencyGraph', sessionId })
        post({ type: 'dependencyGraph', requestId, graph: servicePayload(graph) })
        return
      }
      case 'lint': {
        const report = await host.client.request({
          domain: 'lint',
          request: { type: 'run', ...request.lint, rootPath }
        })
        post({ type: 'linted', requestId, report: servicePayload(report) })
        return
      }
    }
  } catch (error) {
    post({
      type: 'error',
      requestId,
      error: hostErrorFromUnknown(error),
      revision: session?.revision
    })
  }
}

self.onmessage = (event: MessageEvent<Incoming>) => {
  const request = event.data
  if (isBedrockDataMessage(request)) return
  const attempt = session?.build
  if (request.type === 'authorize') {
    if (
      attempt &&
      typeof attempt.phase === 'object' &&
      attempt.requestId === request.requestId &&
      attempt.phase.publication.sessionId === request.session &&
      attempt.phase.publication.permit.revision === request.revision
    )
      attempt.phase.authorize(request.granted)
    return
  }
  // Cancel can interrupt a script. Once authorization starts, close waits for
  // publication or rollback to finish before flushing and disposing the session.
  if (
    request.type === 'cancel' ||
    (request.type === 'close' && (!attempt || attempt.phase === 'computing'))
  ) {
    void dispatch(request)
    return
  }
  if (
    request.type === 'apply' &&
    request.session === session?.id &&
    attempt &&
    attempt.phase !== 'committing'
  ) {
    attempt.invalid ??= 'stale-revision'
    if (typeof attempt.phase === 'object') attempt.phase.authorize(false)
  }
  void queue.enqueue(() => dispatch(request))
}
