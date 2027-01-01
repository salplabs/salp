import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { isBedrockDataMessage } from './bedrockDataShare'
import { openWorkerProjectSession } from './projectBuildWorker'

type Request = WorkerRequest & { root?: unknown }
class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: ((event: MessageEvent) => void) | null = null
  terminate = vi.fn()
  posts: Request[] = []
  constructor() {
    FakeWorker.instances.push(this)
  }
  postMessage(message: Request) {
    if (isBedrockDataMessage(message)) return
    this.posts.push(message)
    if (message.type === 'open')
      queueMicrotask(() =>
        this.reply({ type: 'opened', requestId: message.requestId, session: 's1', revision: 0 })
      )
    if (message.type === 'setMode')
      queueMicrotask(() => this.reply({ type: 'modeSet', requestId: message.requestId }))
    if (message.type === 'apply')
      queueMicrotask(() =>
        this.reply({
          type: 'applied',
          requestId: message.requestId,
          delta: { revision: 2, changed: [] }
        })
      )
  }
  reply(message: WorkerMessage) {
    this.onmessage?.({ data: message } as MessageEvent<WorkerMessage>)
  }
  latest(type: Request['type']) {
    return [...this.posts].reverse().find(message => message.type === type)!
  }
  prepare(revision = 1) {
    this.reply({
      type: 'prepared',
      requestId: this.latest('build').requestId,
      session: 's1',
      revision
    })
  }
  finish(revision = 1) {
    this.reply({
      type: 'built',
      requestId: this.latest('build').requestId,
      stats: { inputRevision: revision } as Extract<WorkerMessage, { type: 'built' }>['stats']
    })
  }
  fail(revision: number) {
    this.reply({
      type: 'error',
      requestId: this.latest('build').requestId,
      revision,
      error: { code: 'internal', message: 'prepare failed', paths: [], causes: [] }
    })
  }
}
async function setup() {
  FakeWorker.instances = []
  vi.stubGlobal('Worker', FakeWorker)
  const session = await openWorkerProjectSession({} as FileSystemDirectoryHandle)
  return { session, worker: FakeWorker.instances[0]! }
}
afterEach(() => vi.unstubAllGlobals())
const started = (worker: FakeWorker) =>
  vi.waitFor(() => expect(worker.latest('build')).toBeTruthy())

it('keeps a saved-only build publishable while unsaved editor drafts change', async () => {
  FakeWorker.instances = []
  vi.stubGlobal('Worker', FakeWorker)
  const session = await openWorkerProjectSession({} as FileSystemDirectoryHandle, {
    savedOnly: true
  })
  const worker = FakeWorker.instances[0]!
  const build = session.build()
  await started(worker)
  expect(
    await session.applyChanges([
      { path: 'BP/example.json', kind: 'overlay', source: '{"draft":true}' },
      { path: 'BP/texture.png', kind: 'binary-overlay', bytes: new Uint8Array([1, 2]) },
      { path: 'config.json', kind: 'overlay', source: 'invalid draft config' }
    ])
  ).toEqual({ revision: 0, changed: [] })
  expect(worker.posts.filter(message => message.type === 'apply')).toHaveLength(0)
  worker.prepare()
  expect(worker.latest('authorize')).toMatchObject({ granted: true })
  worker.finish()
  await build
  await session.applyChanges(['BP/example.json'])
  expect(worker.latest('apply')).toMatchObject({ changes: ['BP/example.json'] })
})

it('settles failed computation even when termination throws and can reopen', async () => {
  const { session, worker } = await setup()
  worker.terminate.mockImplementation(() => {
    throw new Error('termination failed')
  })
  const build = session.build()
  const rejected = expect(build).rejects.toBeInstanceOf(AggregateError)
  await started(worker)
  expect(() => worker.onerror?.({ message: 'crashed' } as ErrorEvent)).not.toThrow()
  await rejected
  const next = session.build()
  await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2))
  const replacement = FakeWorker.instances[1]!
  await started(replacement)
  replacement.prepare()
  replacement.finish()
  await next
})

it('rejects pending requests on message-decoding failure', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  const rejected = expect(build).rejects.toThrow('decoded')
  await started(worker)
  worker.onmessageerror?.({} as MessageEvent)
  await rejected
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it('reports publication close and termination failures together', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  await started(worker)
  worker.prepare()
  worker.terminate.mockImplementation(() => {
    throw new Error('termination failed')
  })
  const close = session.dispose()
  const rejected = expect(close).rejects.toBeInstanceOf(AggregateError)
  await vi.waitFor(() => expect(worker.latest('close')).toBeTruthy())
  expect(worker.terminate).not.toHaveBeenCalled()
  worker.finish()
  worker.reply({
    type: 'error',
    requestId: worker.latest('close').requestId,
    error: { code: 'internal', message: 'host close failed', paths: [], causes: [] }
  })
  await build
  await rejected
})

it('protects publication as soon as a grant is sent, before any progress message', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  await started(worker)
  worker.prepare()
  expect(worker.latest('authorize')).toMatchObject({ granted: true, revision: 1 })
  const close = session.dispose()
  await vi.waitFor(() => expect(worker.latest('close')).toBeTruthy())
  expect(worker.terminate).not.toHaveBeenCalled()
  worker.finish()
  worker.reply({ type: 'closed', requestId: worker.latest('close').requestId, session: 's1' })
  await Promise.all([build, close])
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it('disposes computation safely even if a prepared message has not been delivered', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  const rejected = expect(build).rejects.toMatchObject({ code: 'closed' })
  await started(worker)
  await session.dispose()
  worker.prepare() // stale worker message cannot receive a publication grant
  expect(worker.latest('authorize')).toBeUndefined()
  expect(worker.terminate).toHaveBeenCalledOnce()
  await rejected
})

it('invalidates publication immediately while edits wait in the operation queue', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  const rejected = expect(build).rejects.toThrow('prepare failed')
  await started(worker)
  const edit = session.applyChanges([{ path: 'a', kind: 'overlay', source: 'new' }])
  expect(worker.latest('apply')).toBeUndefined()
  worker.prepare()
  expect(worker.latest('authorize')).toMatchObject({ granted: false })
  worker.fail(1)
  await rejected
  await edit
})

it('invalidates a queued build when an edit is requested before the host starts it', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  const rejected = expect(build).rejects.toThrow()
  const edit = session.applyChanges(['a'])
  await started(worker)
  worker.prepare()
  expect(worker.latest('authorize')).toMatchObject({ granted: false })
  worker.fail(1)
  await Promise.all([rejected, edit])
})

it('hard-cancels an unresponsive computation and replays overlays before the next build', async () => {
  const { session, worker } = await setup()
  await session.applyChanges([{ path: 'a', kind: 'overlay', source: 'unsaved' }])
  const build = session.build()
  const rejected = expect(build).rejects.toMatchObject({ code: 'cancelled' })
  await started(worker)
  session.cancel()
  expect(worker.terminate).toHaveBeenCalledOnce()
  await rejected
  const next = session.build()
  await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2))
  const replacement = FakeWorker.instances[1]!
  await started(replacement)
  expect(replacement.latest('apply')).toMatchObject({
    changes: [{ path: 'a', kind: 'overlay', source: 'unsaved' }]
  })
  replacement.prepare(2)
  replacement.finish(2)
  await expect(next).resolves.toMatchObject({ inputRevision: 2 })
})

it('switches mode in the open worker and reopens a cancelled one in that mode', async () => {
  const { session, worker } = await setup()
  await session.setMode('production')
  expect(worker.latest('setMode')).toMatchObject({ session: 's1', mode: 'production' })
  const build = session.build()
  const rejected = expect(build).rejects.toMatchObject({ code: 'cancelled' })
  await started(worker)
  session.cancel()
  await rejected
  await session.setMode('debug')
  // Without a worker there is nothing to switch; the reopen carries the mode.
  expect(FakeWorker.instances).toHaveLength(1)
  const next = session.build()
  await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2))
  const replacement = FakeWorker.instances[1]!
  expect(replacement.latest('open')).toMatchObject({ options: { mode: 'debug' } })
  await started(replacement)
  replacement.prepare()
  replacement.finish()
  await next
})

it('updates revision after failed preparation so retry works without an edit', async () => {
  const { session, worker } = await setup()
  const build = session.build()
  const rejected = expect(build).rejects.toThrow('prepare failed')
  await started(worker)
  worker.fail(7)
  await rejected
  const next = session.build()
  await vi.waitFor(() =>
    expect(worker.posts.filter(message => message.type === 'build')).toHaveLength(2)
  )
  expect(worker.latest('build')).toMatchObject({ revision: 7 })
  worker.prepare(7)
  worker.finish(7)
  await next
})

it('reads dependency snapshots without a build and revokes access after disposal', async () => {
  const { session, worker } = await setup()
  const reading = session.dependencyGraph!()
  await vi.waitFor(() => expect(worker.latest('dependencyGraph')).toBeTruthy())
  worker.reply({
    type: 'dependencyGraph',
    requestId: worker.latest('dependencyGraph').requestId,
    graph: { built: false, current: false, nodes: [] }
  })
  await expect(reading).resolves.toEqual({ built: false, current: false, nodes: [] })
  expect(worker.posts.filter(request => request.type === 'build')).toHaveLength(0)
  const closing = session.dispose()
  await vi.waitFor(() => expect(worker.latest('close')).toBeTruthy())
  worker.reply({ type: 'closed', requestId: worker.latest('close').requestId, session: 's1' })
  await closing
  await expect(session.dependencyGraph!()).rejects.toMatchObject({ code: 'closed' })
})

it('rejects saved-only drafts as soon as the worker starts closing', async () => {
  FakeWorker.instances = []
  vi.stubGlobal('Worker', FakeWorker)
  const session = await openWorkerProjectSession({} as FileSystemDirectoryHandle, {
    savedOnly: true
  })
  const worker = FakeWorker.instances[0]!
  const closing = session.dispose()
  const draft = session.applyChanges([{ path: 'a', kind: 'overlay', source: 'new' }])
  worker.reply({ type: 'closed', requestId: worker.latest('close').requestId, session: 's1' })
  await expect(draft).rejects.toMatchObject({ code: 'closed' })
  await closing
})

it('keeps publication granted while closing with another build queued', async () => {
  const { session, worker } = await setup()
  const first = session.build()
  const queued = session.build()
  await started(worker)
  worker.prepare()
  expect(worker.latest('authorize')).toMatchObject({ granted: true })
  const closing = session.dispose()
  await expect(queued).rejects.toMatchObject({ code: 'closed' })
  expect(worker.terminate).not.toHaveBeenCalled()
  worker.finish()
  worker.reply({ type: 'closed', requestId: worker.latest('close').requestId, session: 's1' })
  await Promise.all([first, closing])
  expect(worker.posts.filter(message => message.type === 'build')).toHaveLength(1)
})
