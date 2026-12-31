import { decodeFrame, encodeFrame } from '@salplabs/protocol'
import { frameCall, replyResponse } from './test/serviceFixtures'
import { TestMessageChannel } from './test/messageChannel'
import { afterEach, expect, it, vi } from 'vite-plus/test'

const state = vi.hoisted(() => {
  const { promise: seedPromise, resolve: finishSeed } = Promise.withResolvers<void>()
  return {
    finishSeed,
    dispatch: vi.fn(async (bytes: Uint8Array) => {
      const request = decodeFrame(bytes) as {
        domain: string
        request: {
          type: string
          sessionId?: string
          rootUri?: string | null
          messages?: string[]
        }
      }
      const encode = (response: unknown) => encodeFrame({ domain: 'language', response })
      switch (request.request.type) {
        case 'openSession':
          return encode({
            type: 'sessionOpened',
            sessionId: 'lsp-1',
            rootUri: request.request.rootUri || 'file:///workspace'
          })
        case 'awaitWorkspaceSeed':
          await seedPromise
          return encode({ type: 'empty' })
        case 'sendMessages':
          return encode({
            type: 'messages',
            messages: request.request.messages ?? [],
            pending: false
          })
        case 'applyWorkspaceFileChange':
          return encode({ type: 'messages', messages: [], pending: false })
        case 'disposeSession':
          return encode({ type: 'empty' })
        default:
          throw new Error(`unexpected language request ${request.request.type}`)
      }
    }),
    registerProjectRoot: vi.fn()
  }
})

const offer = vi.hoisted(() => Promise.withResolvers<void>())
vi.mock('./wasmModuleShare', () => ({ workspaceModuleOffered: offer.promise }))
vi.mock('./wasmArtifacts', () => ({
  loadWorkspaceWasm: vi.fn(async () => ({
    dispatch: state.dispatch,
    registerProjectRoot: state.registerProjectRoot
  }))
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.resetModules()
})

it('opens a project with one request, forwards service requests and lets edits pass a pending seed', async () => {
  const replies = new Map<
    number,
    (reply: { ok: boolean; result?: unknown; error?: string }) => void
  >()
  const scope = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    postMessage: (reply: { id: number; ok: boolean; result?: unknown; error?: string }) =>
      replies.get(reply.id)?.(reply)
  }
  vi.stubGlobal('self', scope)
  await import('./lspWorker')
  let nextId = 0
  function post(request: Record<string, unknown>) {
    const id = ++nextId
    return new Promise<{ ok: boolean; result?: unknown; error?: string }>(resolve => {
      replies.set(id, resolve)
      scope.onmessage!({ data: { request: { id, ...request }, handle: {} } } as MessageEvent)
    })
  }
  const language = async (request: Record<string, unknown>) => {
    const reply = await post({ ...frameCall({ domain: 'language', request } as never) })
    return reply.ok ? { ...reply, result: replyResponse(reply.result) } : reply
  }

  // The engine loads as soon as the page offers it, before any request.
  const { loadWorkspaceWasm } = await import('./wasmArtifacts')
  expect(loadWorkspaceWasm).not.toHaveBeenCalled()
  offer.resolve()
  await vi.waitFor(() => expect(loadWorkspaceWasm).toHaveBeenCalledOnce())

  const message = '{"id":1,"method":"initialize"}'
  const initialize = new TextEncoder().encode(message)
  const opened = await post({
    kind: 'open',
    rootPath: 'browser-lsp',
    rootUri: 'file:///workspace',
    initialize,
    port: new TestMessageChannel().port1
  })
  expect(loadWorkspaceWasm).toHaveBeenCalledOnce()
  expect(state.registerProjectRoot).toHaveBeenCalledExactlyOnceWith('browser-lsp', {})
  expect(opened).toMatchObject({
    ok: true,
    result: { sessionId: 'lsp-1', rootUri: 'file:///workspace' }
  })
  expect(replyResponse((opened.result as { frame: ArrayBuffer }).frame)).toEqual({
    domain: 'language',
    response: { type: 'messages', messages: [initialize], pending: false }
  })
  let seeded = false
  const ready = language({ type: 'awaitWorkspaceSeed', sessionId: 'lsp-1' }).then(() => {
    seeded = true
  })
  const sent = await language({ type: 'sendMessages', sessionId: 'lsp-1', messages: [message] })
  expect(sent.result).toEqual({
    domain: 'language',
    response: { type: 'messages', messages: [message], pending: false }
  })
  await language({
    type: 'applyWorkspaceFileChange',
    sessionId: 'lsp-1',
    change: { path: 'BP/entity.json', source: '{}' }
  })
  await language({ type: 'disposeSession', sessionId: 'lsp-1' })
  expect(seeded).toBe(false)

  const failed = await language({ type: 'classifyFiles', files: [{ path: 'a.json' }] })
  expect(failed).toMatchObject({
    ok: false,
    error: expect.stringContaining('language/classifyFiles')
  })

  state.finishSeed()
  await ready
})
