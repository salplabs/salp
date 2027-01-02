import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { BEDROCK_DATA_MESSAGE } from './bedrockDataShare'
import { decodeFrame, encodeFrame, PROTOCOL_VERSION } from '@salplabs/protocol'

async function setup() {
  vi.resetModules()
  let revision = 0
  const commitBuild = vi.fn(() => ({
    domain: 'build',
    response: {
      type: 'stats',
      inputRevision: revision,
      filesWritten: 1,
      filesCached: 0,
      filesRebuilt: 1,
      filesDiscovered: 1,
      filesOmitted: 0,
      filesPruned: 0,
      artifactHits: 0,
      artifactMisses: 0,
      warnings: []
    }
  }))
  const handlers: Record<string, () => unknown> = {
    'build:openSession': () => ({
      domain: 'build',
      response: { type: 'sessionOpened', sessionId: 's1' }
    }),
    'build:cancelSession': () => ({ domain: 'build', response: { type: 'empty' } }),
    'build:flushSession': () => ({ domain: 'build', response: { type: 'empty' } }),
    'build:disposeSession': () => ({ domain: 'build', response: { type: 'empty' } }),
    'build:prepareSession': () => {
      revision = 4
      return {
        domain: 'build',
        response: {
          type: 'prepared',
          stats: {
            inputRevision: revision,
            filesWritten: 0,
            filesCached: 0,
            filesRebuilt: 0,
            filesDiscovered: 0,
            filesOmitted: 0,
            filesPruned: 0,
            artifactHits: 0,
            artifactMisses: 0,
            warnings: []
          },
          permit: { session: 's1:attempt', revision }
        }
      }
    },
    'build:commitSession': commitBuild,
    'build:abandonPrepared': () => ({ domain: 'build', response: { type: 'empty' } }),
    'build:applyChanges': () => ({
      domain: 'build',
      response: { type: 'sourceDelta', revision: (revision += 1), changed: [] }
    })
  }
  const requests: Array<{ domain: string; request: { type: string } }> = []
  const dispatch = vi.fn(async (bytes: Uint8Array) => {
    const request = decodeFrame(bytes) as {
      domain: string
      request: { type: string }
    }
    requests.push(request)
    const key = `${request.domain}:${request.request.type}`
    const handler = handlers[key]
    if (!handler) throw new Error(`unexpected service request ${key}`)
    return encodeFrame(await handler())
  })

  vi.doMock('./wasmArtifacts', () => ({
    loadWorkspaceWasm: async () => ({
      default: async () => {},
      protocolInfo: () => ({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['build', 'binary-overlays']
      }),
      dispatch,
      registerProjectRoot: vi.fn()
    })
  }))
  const replies: WorkerMessage[] = []
  const scope = {
    postMessage: (message: WorkerMessage) => replies.push(message),
    onmessage: (_: MessageEvent) => {}
  }
  vi.stubGlobal('self', scope)
  await import('./projectSession.worker')
  const send = (data: WorkerRequest | (WorkerRequest & { root: object })) =>
    scope.onmessage({ data } as MessageEvent)
  send({ type: 'open', requestId: 1, projectId: 'test', root: {} })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'opened')).toBe(true))
  requests.length = 0
  return { send, replies, commitBuild, handlers, requests }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.doUnmock('./wasmArtifacts')
})

it('ignores bedrock catalog deliveries in onmessage (projectBuildWorker posts them on spawn)', async () => {
  const { send, replies, requests } = await setup()
  const before = replies.length
  send({ type: BEDROCK_DATA_MESSAGE, buffer: new ArrayBuffer(8) } as unknown as WorkerRequest)
  await Promise.resolve()
  await Promise.resolve()
  expect(replies.length).toBe(before)
  expect(requests).toHaveLength(0)

  // Session remains usable after the share message.
  send({ type: 'build', requestId: 2, session: 's1', revision: 0, full: true })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
  expect(requests[0]!.request).toMatchObject({ type: 'prepareSession', full: true })
})

it('warms loadWorkspaceWasm without opening a project session', async () => {
  vi.resetModules()
  const loadWorkspaceWasm = vi.fn(async () => ({
    default: async () => {},
    protocolInfo: () => ({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: ['build', 'binary-overlays']
    }),
    dispatch: vi.fn(),
    registerProjectRoot: vi.fn()
  }))
  vi.doMock('./wasmArtifacts', () => ({ loadWorkspaceWasm }))
  const warmReplies: WorkerMessage[] = []
  const scope = {
    postMessage: (message: WorkerMessage) => warmReplies.push(message),
    onmessage: (_: MessageEvent) => {}
  }
  vi.stubGlobal('self', scope)
  await import('./projectSession.worker')
  scope.onmessage({ data: { type: 'warm', requestId: 9 } } as MessageEvent)
  await vi.waitFor(() => expect(warmReplies.some(message => message.type === 'warmed')).toBe(true))
  expect(loadWorkspaceWasm).toHaveBeenCalledOnce()
  expect(warmReplies.find(message => message.type === 'warmed')).toMatchObject({
    type: 'warmed',
    requestId: 9,
    elapsedMs: expect.any(Number)
  })
})

it('does not call Rust publication until the main thread grants the matching prepare', async () => {
  const { send, replies, commitBuild, requests } = await setup()
  send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
  expect(replies.find(message => message.type === 'prepared')).toEqual({
    type: 'prepared',
    requestId: 2,
    session: 's1',
    revision: 4
  })
  const grant = {
    type: 'authorize',
    requestId: 2,
    session: 's1',
    revision: 4,
    granted: true
  } as const
  for (const mismatch of [{ requestId: 3 }, { session: 'wrong' }, { revision: 5 }]) {
    send({ ...grant, ...mismatch })
    await Promise.resolve()
    expect(commitBuild).not.toHaveBeenCalled()
  }
  send(grant)
  send(grant) // A consumed authorization cannot publish twice.
  await vi.waitFor(() =>
    expect(replies.find(message => message.type === 'built')).toMatchObject({
      stats: { inputRevision: 4 }
    })
  )
  expect(commitBuild).toHaveBeenCalledOnce()
  expect(requests.find(({ request }) => request.type === 'commitSession')).toMatchObject({
    request: { sessionId: 's1', permit: { session: 's1:attempt', revision: 4 } }
  })
})

it('denies publication and returns the discovered revision when authorization is refused', async () => {
  const { send, replies, commitBuild } = await setup()
  send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
  send({ type: 'authorize', requestId: 2, session: 's1', revision: 4, granted: false })
  await vi.waitFor(() =>
    expect(replies.find(message => message.type === 'error')).toMatchObject({
      revision: 4,
      error: { code: 'stale-revision' }
    })
  )
  expect(commitBuild).not.toHaveBeenCalled()
})

it('releases the session and reports cache persistence failure on close', async () => {
  const { send, replies, handlers, requests } = await setup()
  handlers['build:flushSession'] = () => {
    throw Object.assign(new Error('disk failure'), { code: 'internal' })
  }
  send({ type: 'close', requestId: 2, session: 's1' })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'error')).toBe(true))
  expect(replies.some(message => message.type === 'closed')).toBe(false)
  expect(requests.some(({ request }) => request.type === 'disposeSession')).toBe(true)
  send({ type: 'build', requestId: 3, session: 's1', revision: 0 })
  await vi.waitFor(() =>
    expect(
      replies.find(message => message.type === 'error' && message.requestId === 3)
    ).toMatchObject({ error: { code: 'closed' } })
  )
})

it('releases a refused prepare so the superseding edit is applied (shared fixture)', async () => {
  const { send, replies, requests } = await setup()
  send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
  send({
    type: 'apply',
    requestId: 3,
    session: 's1',
    changes: [{ path: 'BP/hello.molang', kind: 'overlay', source: 'math.cos(2)' }]
  })
  send({ type: 'authorize', requestId: 2, session: 's1', revision: 4, granted: false })
  await vi.waitFor(() =>
    expect(replies.some(message => message.type === 'applied' && message.requestId === 3)).toBe(
      true
    )
  )
  const applied = replies.find(message => message.type === 'applied')
  send({
    type: 'build',
    requestId: 4,
    session: 's1',
    revision: applied?.type === 'applied' ? applied.delta.revision : -1
  })
  await vi.waitFor(() =>
    expect(replies.filter(message => message.type === 'prepared')).toHaveLength(2)
  )
  send({ type: 'authorize', requestId: 4, session: 's1', revision: 4, granted: true })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'built')).toBe(true))

  // crates/service replays this fixture against a real Service.
  const fixture = JSON.parse(
    readFileSync(
      new URL('../../../fixtures/service/refused-publication.json', import.meta.url),
      'utf8'
    )
  ) as {
    requests: Array<{ domain: string; request: { type: string; changes?: unknown } }>
  }
  const kinds = (list: typeof requests) =>
    list.map(({ domain, request }) => `${domain}/${request.type}`)
  expect(kinds(requests)).toEqual(kinds(fixture.requests))
  expect(requests[2]).toMatchObject({ request: { changes: fixture.requests[2]!.request.changes } })
})

it.each([
  { session: '', revision: 0 },
  { session: 'wrong', revision: 0 },
  { session: 's1', revision: 1 }
])('rejects obsolete build %o before preparation', async identity => {
  const { send, replies, requests } = await setup()
  send({ type: 'build', requestId: 2, ...identity })
  await vi.waitFor(() =>
    expect(replies.find(message => message.type === 'error')).toMatchObject({
      error: { code: 'stale-revision' }
    })
  )
  expect(requests).toHaveLength(0)
})

it.each(['cancel', 'apply'] as const)(
  'releases a prepared build invalidated by %s even if authorization is granted',
  async type => {
    const { send, replies, commitBuild, requests } = await setup()
    send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
    await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
    send(
      type === 'cancel'
        ? { type, requestId: 3, session: 's1' }
        : { type, requestId: 3, session: 's1', changes: ['BP/changed.json'] }
    )
    send({ type: 'authorize', requestId: 2, session: 's1', revision: 4, granted: true })
    await vi.waitFor(() =>
      expect(replies.find(message => message.type === 'error')).toMatchObject({
        error: { code: type === 'cancel' ? 'cancelled' : 'stale-revision' }
      })
    )
    expect(requests.some(({ request }) => request.type === 'abandonPrepared')).toBe(true)
    expect(commitBuild).not.toHaveBeenCalled()
  }
)

it.each([undefined, 'commit-failed', 'rollback-failed'] as const)(
  'drains publication before close after %s',
  async code => {
    const { send, replies, handlers, requests, commitBuild } = await setup()
    let finish!: () => void
    handlers['build:commitSession'] = async () => {
      await new Promise<void>(resolve => {
        finish = resolve
      })
      if (code) throw Object.assign(new Error(code), { code })
      return commitBuild()
    }
    send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
    await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
    send({ type: 'close', requestId: 3, session: 's1' }) // Authorization must drain too.
    send({ type: 'authorize', requestId: 2, session: 's1', revision: 4, granted: true })
    await vi.waitFor(() =>
      expect(requests.some(({ request }) => request.type === 'commitSession')).toBe(true)
    )
    expect(
      requests.some(
        ({ request }) => request.type === 'disposeSession' || request.type === 'flushSession'
      )
    ).toBe(false)
    finish()
    await vi.waitFor(() => expect(replies.some(message => message.type === 'closed')).toBe(true))
    expect(
      replies.find(
        message => message.requestId === 2 && (message.type === 'built' || message.type === 'error')
      )
    ).toMatchObject(code ? { type: 'error', error: { code } } : { type: 'built' })
    expect(requests.slice(-2).map(({ request }) => request.type)).toEqual([
      'flushSession',
      'disposeSession'
    ])
  }
)

it('answers dependency graph reads from the retained build session without preparing output', async () => {
  const { send, replies, handlers, requests } = await setup()
  const graph = {
    built: true,
    current: true,
    nodes: [{ path: 'BP/entity.json', imports: ['BP/base.json'] }]
  }
  handlers['build:dependencyGraph'] = () => ({
    domain: 'build',
    response: { type: 'dependencyGraph', ...graph }
  })
  send({ type: 'dependencyGraph', requestId: 30, session: 's1' })
  await vi.waitFor(() =>
    expect(replies).toContainEqual({ type: 'dependencyGraph', requestId: 30, graph })
  )
  expect(requests).toEqual([
    { domain: 'build', request: { type: 'dependencyGraph', sessionId: 's1' } }
  ])
})

it('ignores a stale close without cancelling the active session', async () => {
  const { send, replies, requests } = await setup()
  send({ type: 'close', session: 'old', requestId: 2 })
  await vi.waitFor(() =>
    expect(replies).toContainEqual({ type: 'closed', session: 'old', requestId: 2 })
  )
  send({ type: 'apply', session: 's1', requestId: 3, changes: ['BP/a.json'] })
  await vi.waitFor(() =>
    expect(replies.find(reply => reply.requestId === 3 && reply.type !== 'progress')).toMatchObject(
      { type: 'applied' }
    )
  )
  expect(requests.map(call => call.request.type)).toEqual(['applyChanges'])
})

it('forgets a disposed project even when the replacement fails to open', async () => {
  const { send, replies, requests, handlers } = await setup()
  handlers['build:openSession'] = () => {
    throw new Error('open failed')
  }
  send({ type: 'open', projectId: 'next', root: {}, requestId: 2 })
  send({ type: 'apply', session: 's1', requestId: 3, changes: ['BP/a.json'] })
  await vi.waitFor(() =>
    expect(replies.find(reply => reply.requestId === 3 && reply.type !== 'progress')).toMatchObject(
      { type: 'error', error: { code: 'closed' } }
    )
  )
  expect(requests.map(call => call.request.type)).toEqual(['disposeSession', 'openSession'])
})

it('reports cancellation errors and still releases the session during close', async () => {
  const { send, replies, handlers, requests } = await setup()
  handlers['build:cancelSession'] = () => {
    throw new Error('cancel failed')
  }
  send({ type: 'cancel', session: 's1', requestId: 2 })
  await vi.waitFor(() =>
    expect(replies.find(reply => reply.requestId === 2)).toMatchObject({
      type: 'error',
      error: { message: 'cancel failed' }
    })
  )
  send({ type: 'close', session: 's1', requestId: 3 })
  await vi.waitFor(() =>
    expect(replies.find(reply => reply.requestId === 3)).toMatchObject({ type: 'error' })
  )
  expect(requests.map(call => call.request.type)).toEqual([
    'cancelSession',
    'cancelSession',
    'flushSession',
    'disposeSession'
  ])
})

it('rejects edits for another session without revoking a valid publication', async () => {
  const { send, replies, commitBuild } = await setup()
  send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
  await vi.waitFor(() => expect(replies.some(reply => reply.type === 'prepared')).toBe(true))
  send({ type: 'apply', requestId: 3, session: 'other', changes: ['BP/a.json'] })
  send({ type: 'authorize', requestId: 2, session: 's1', revision: 4, granted: true })
  await vi.waitFor(() =>
    expect(replies.find(reply => reply.requestId === 3)).toMatchObject({
      type: 'error',
      error: { code: 'stale-revision' }
    })
  )
  expect(commitBuild).toHaveBeenCalledOnce()
  expect(replies.some(reply => reply.type === 'built')).toBe(true)
})

it('releases the permit on cancellation without waiting for a browser reply', async () => {
  const { send, replies, requests, commitBuild } = await setup()
  send({ type: 'build', requestId: 2, session: 's1', revision: 0 })
  await vi.waitFor(() => expect(replies.some(message => message.type === 'prepared')).toBe(true))
  send({ type: 'cancel', requestId: 3, session: 's1' })
  await vi.waitFor(() =>
    expect(replies.find(message => message.type === 'error')).toMatchObject({
      requestId: 2,
      error: { code: 'cancelled' }
    })
  )
  expect(requests.filter(({ request }) => request.type === 'abandonPrepared')).toEqual([
    expect.objectContaining({
      request: {
        type: 'abandonPrepared',
        sessionId: 's1',
        permit: { session: 's1:attempt', revision: 4 }
      }
    })
  ])
  expect(commitBuild).not.toHaveBeenCalled()
})
