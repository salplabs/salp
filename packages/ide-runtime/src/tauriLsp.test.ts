import type { ServiceTransport } from './serviceClient'
import { protocolInfoEnvelope } from './test/serviceFixtures'
import type { LanguageQuery, Request } from '@salplabs/protocol'
import { createServiceClient } from './serviceClient'
import { describe, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'
import { openTauriLanguageServer } from './tauriLsp'

const client = (invoke: unknown) =>
  createServiceClient({ invoke: invoke as ServiceTransport['invoke'] })

type Handler = (envelope: Request) => unknown

/** A scripted desktop service; unlisted language requests answer `empty`. */
function service(overrides: Record<string, Handler> = {}) {
  return vi.fn(async (envelope: Request) => {
    const handler = overrides[envelope.request.type]
    if (handler) return handler(envelope)
    switch (envelope.request.type) {
      case 'protocolInfo':
        return protocolInfoEnvelope({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: ['language']
        })
      case 'openSession':
        return {
          domain: 'language',
          response: { type: 'sessionOpened', sessionId: 'session-1', rootUri: 'file:///workspace' }
        }
      case 'sendMessages':
      case 'awaitMessages':
      case 'applyWorkspaceFileChange':
      case 'applyWorkspaceFileChanges':
      case 'setWorkspaceSnapshot':
        return { domain: 'language', response: { type: 'messages', messages: [], pending: false } }
      default:
        return { domain: 'language', response: { type: 'empty' } }
    }
  })
}

const calls = (invoke: ReturnType<typeof service>, type: string) =>
  invoke.mock.calls.filter(([envelope]) => envelope.request.type === type)

describe('desktop language session', () => {
  it('reports failure to claim a prewarmed session instead of opening a second one', async () => {
    const native = await import('./nativeInvoke')
    const invoke = vi.spyOn(native, 'nativeInvoke').mockRejectedValue(new Error('Claim failed'))
    vi.stubGlobal('location', { protocol: 'tauri:' })
    try {
      await expect(openTauriLanguageServer({ projectPath: '/workspace' })).rejects.toThrow(
        'Claim failed'
      )
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      invoke.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('awaits native session release and returns a canonical close promise', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const invoke = service({
      disposeSession: async () => {
        await gate
        return { domain: 'language', response: { type: 'empty' } }
      }
    })
    const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
    let settled = false
    const close = connection.dispose()
    expect(connection.dispose()).toBe(close)
    void close.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    finish()
    await close
    expect(calls(invoke, 'disposeSession')).toHaveLength(1)
  })

  it('does not wait for a superseded session, and ends it when it arrives', async () => {
    const arrival = Promise.withResolvers<void>()
    const invoke = service({
      openSession: async () => {
        await arrival.promise
        return {
          domain: 'language',
          response: { type: 'sessionOpened', sessionId: 'late', rootUri: 'file:///workspace' }
        }
      }
    })
    const superseded = new AbortController()
    const opening = openTauriLanguageServer(
      { projectPath: '/workspace', signal: superseded.signal },
      client(invoke)
    )
    await vi.waitFor(() => expect(calls(invoke, 'openSession')).toHaveLength(1))
    superseded.abort()
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls(invoke, 'disposeSession')).toHaveLength(0)
    arrival.resolve()
    await vi.waitFor(() => expect(calls(invoke, 'disposeSession')).toHaveLength(1))
    expect(calls(invoke, 'disposeSession')[0]![0].request).toMatchObject({ sessionId: 'late' })
  })

  it('becomes ready after the workspace seed and then awaits background messages', async () => {
    let finishSeed!: () => void
    const seed = new Promise<void>(resolve => {
      finishSeed = resolve
    })
    const invoke = service({
      awaitWorkspaceSeed: async () => {
        await seed
        return { domain: 'language', response: { type: 'empty' } }
      }
    })
    const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
    let ready = false
    void connection.ready.then(() => {
      ready = true
    })
    await Promise.resolve()
    expect(ready).toBe(false)
    expect(calls(invoke, 'awaitMessages')).toHaveLength(0)
    finishSeed()
    await connection.ready
    await vi.waitFor(() => expect(calls(invoke, 'awaitMessages')).toHaveLength(1))
    await connection.dispose()
  })

  it('reports a failed workspace seed and still releases the native session', async () => {
    const onConnectionError = vi.fn()
    const invoke = service({
      awaitWorkspaceSeed: () => {
        throw new Error('seed failed')
      }
    })
    const connection = await openTauriLanguageServer(
      { projectPath: '/workspace', onConnectionError },
      client(invoke)
    )
    await expect(connection.ready).rejects.toThrow(/seed failed/)
    expect(onConnectionError).toHaveBeenCalledOnce()
    await connection.dispose()
    expect(calls(invoke, 'disposeSession')).toHaveLength(1)
  })

  it('follows files once the project is indexed, until the session closes', async () => {
    const waiting: ((response: unknown) => void)[] = []
    const invoke = service({
      nextOutsideChanges: () => new Promise(resolve => waiting.push(resolve))
    })
    const onOutsideChanges = vi.fn()
    const connection = await openTauriLanguageServer(
      { projectPath: '/workspace', onOutsideChanges },
      client(invoke)
    )
    const received: unknown[] = []
    connection.subscribe(message => received.push(message))
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    const messages = [new TextEncoder().encode('{"method":"news"}')]
    waiting[0]!({
      domain: 'language',
      response: {
        type: 'outsideChanges',
        batch: { messages, pending: false },
        paths: ['BP/a.json'],
        everything: false
      }
    })
    // It waits for the next change right away, and only once.
    await vi.waitFor(() => expect(waiting).toHaveLength(2))
    expect(onOutsideChanges).toHaveBeenCalledExactlyOnceWith({
      paths: ['BP/a.json'],
      everything: false
    })
    expect(received).toHaveLength(1)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await connection.dispose()
    waiting[1]!(Promise.reject(new Error('LSP session not found')))
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(warn).not.toHaveBeenCalled()
    expect(waiting).toHaveLength(2)
    warn.mockRestore()
  })

  it('answers queries only after edits the editor already sent', async () => {
    let releaseEdit!: () => void
    const editDelivered = new Promise<void>(resolve => {
      releaseEdit = resolve
    })
    const order: string[] = []
    const invoke = service({
      sendMessages: async () => {
        await editDelivered
        order.push('edit')
        return { domain: 'language', response: { type: 'messages', messages: [], pending: false } }
      },
      query: () => {
        order.push('query')
        return {
          domain: 'language',
          response: { type: 'queryResult', result: { type: 'paths', paths: [] } }
        }
      }
    })
    const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
    await connection.ready
    connection.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri: 'file:///workspace/a.json', version: 2 },
          contentChanges: []
        }
      }),
      { method: 'textDocument/didChange' }
    )
    const query = connection.query({
      type: 'lightningFind',
      fileTypes: ['entity'],
      cacheKey: 'identifier',
      matches: [],
      fetchAll: false
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(order).toEqual([])
    releaseEdit()
    await query
    expect(order).toEqual(['edit', 'query'])
    await connection.dispose()
  })

  it('reports a failed background wait without waiting for another editor request', async () => {
    const onConnectionError = vi.fn()
    const invoke = service({
      sendMessages: () => ({
        domain: 'language',
        response: { type: 'messages', messages: [], pending: true }
      }),
      awaitMessages: () => {
        throw new Error('LSP session timed out during deferred diagnostics')
      }
    })
    const connection = await openTauriLanguageServer(
      { projectPath: '/workspace', onConnectionError },
      client(invoke)
    )
    await connection.ready
    connection.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: { textDocument: { uri: 'file:///workspace/demo.json' } }
      }),
      { method: 'textDocument/didOpen' }
    )
    await vi.waitFor(() => expect(onConnectionError).toHaveBeenCalledOnce())
    expect(onConnectionError.mock.calls[0]?.[0]).toMatchObject({
      message: 'LSP session timed out during deferred diagnostics'
    })
    await connection.dispose()
  })

  it('keeps awaiting until background work is drained, then stops', async () => {
    const delivered: unknown[] = []
    let waits = 0
    const invoke = service({
      setWorkspaceSnapshot: () => ({
        domain: 'language',
        response: { type: 'messages', messages: [], pending: true }
      }),
      awaitMessages: () => {
        waits += 1
        return {
          domain: 'language',
          response: {
            type: 'messages',
            messages: [new TextEncoder().encode(`{"wait":${waits}}`)],
            pending: waits < 3
          }
        }
      }
    })
    const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
    connection.subscribe(message => delivered.push(message))
    await connection.ready
    await connection.setWorkspaceSnapshot?.({
      rootUri: 'file:///workspace',
      configSource: '{}',
      files: []
    })
    await vi.waitFor(() => expect(delivered).toEqual([{ wait: 1 }, { wait: 2 }, { wait: 3 }]))
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(calls(invoke, 'awaitMessages')).toHaveLength(3)
    await connection.dispose()
  })
})

it.each([
  { protocolVersion: PROTOCOL_VERSION - 1, capabilities: ['language'] },
  { protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] }
])('negotiates with the actual language transport before creating a session: %j', async info => {
  const invoke = vi.fn(async () => protocolInfoEnvelope(info))
  await expect(
    openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
  ).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke.mock.calls).toEqual([[{ domain: 'project', request: { type: 'protocolInfo' } }]])
})

it('routes native LSP work through generated request envelopes', async () => {
  const invoke = service({
    openSession: () => ({
      domain: 'language',
      response: { type: 'sessionOpened', sessionId: 'typed-lsp', rootUri: 'file:///project' }
    }),
    query: () => ({
      domain: 'language',
      response: { type: 'queryResult', result: { type: 'paths', paths: ['BP/entity.json'] } }
    })
  })
  const connection = await openTauriLanguageServer(
    { projectPath: '/project', rootUri: 'file:///project' },
    client(invoke)
  )
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: { type: 'openSession', path: '/project', rootUri: 'file:///project' }
  })
  await connection.ready
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: { type: 'awaitWorkspaceSeed', sessionId: 'typed-lsp' }
  })
  connection.send('{"jsonrpc":"2.0","method":"initialized","params":{}}', { method: 'initialized' })
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith({
      domain: 'language',
      request: {
        type: 'sendMessages',
        sessionId: 'typed-lsp',
        messages: [new TextEncoder().encode('{"jsonrpc":"2.0","method":"initialized","params":{}}')]
      }
    })
  )
  await connection.applyWorkspaceFileChange({ path: 'BP/entity.json', source: null, revision: 7 })
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: {
      type: 'applyWorkspaceFileChange',
      sessionId: 'typed-lsp',
      change: { path: 'BP/entity.json', source: null, revision: 7 }
    }
  })
  const snapshot = { rootUri: 'file:///project', configSource: '{}', files: [], revision: 8 }
  await connection.setWorkspaceSnapshot?.(snapshot)
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: { type: 'setWorkspaceSnapshot', sessionId: 'typed-lsp', snapshot }
  })
  const query: LanguageQuery = {
    type: 'lightningFind',
    fileTypes: ['entity'],
    cacheKey: 'identifier',
    matches: [],
    fetchAll: false
  }
  await expect(connection.query(query)).resolves.toEqual({
    type: 'paths',
    paths: ['BP/entity.json']
  })
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: { type: 'query', sessionId: 'typed-lsp', query }
  })
  await connection.dispose()
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: { type: 'disposeSession', sessionId: 'typed-lsp' }
  })
  await expect(
    connection.applyWorkspaceFileChange({ path: 'a', source: null })
  ).rejects.toMatchObject({ code: 'closed' })
  await expect(connection.query(query)).rejects.toMatchObject({ code: 'closed' })
})

it('routes the all-groups helper through the retained native language session', async () => {
  const { requestFeatureGroups } = await import('./featureGroups')
  const groups = [{ seedPath: 'BP/entities/demo.json', seedIdentifier: 'demo:entity', members: [] }]
  const invoke = service({
    query: () => ({
      domain: 'language',
      response: { type: 'queryResult', result: { type: 'featureGroups', groups } }
    })
  })
  const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
  await expect(requestFeatureGroups(connection)).resolves.toEqual(groups)
  expect(invoke).toHaveBeenCalledWith({
    domain: 'language',
    request: { type: 'query', sessionId: 'session-1', query: { type: 'featureGroups' } }
  })
  await connection.dispose()
})

it('assembles jigsaw previews in the session with only the path, seed and depth', async () => {
  const preview = { size: [1, 1, 1], palette: [{ name: 'minecraft:stone' }], quads: [] }
  const invoke = service({
    assembleJigsaw: () => ({
      domain: 'language',
      response: {
        type: 'jigsaw',
        preview,
        diagnostics: [],
        pieceCount: 1,
        seed: 7,
        structure: new Uint8Array(),
        pieces: [],
        connectors: [],
        relatedPaths: ['BP/worldgen/structures/town.json']
      }
    })
  })
  const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
  const result = await connection.assembleJigsaw!({
    sourcePath: 'BP/worldgen/structures/town.json',
    seed: 7.9
  })
  expect(calls(invoke, 'assembleJigsaw')[0]?.[0]).toEqual({
    domain: 'language',
    request: {
      type: 'assembleJigsaw',
      sessionId: 'session-1',
      sourcePath: 'BP/worldgen/structures/town.json',
      seed: 7,
      maxDepth: null,
      overlays: []
    }
  })
  expect(result.pieceCount).toBe(1)
  expect(result.relatedPaths).toEqual(['BP/worldgen/structures/town.json'])
  expect(result.preview.palette[0]).toMatchObject({ name: 'minecraft:stone', states: {} })
  await connection.dispose()
})

it('publishes a workspace change batch in one request and rejects it after disposal', async () => {
  const invoke = service()
  const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
  const changes = Array.from({ length: 32 }, (_, index) => ({
    path: `BP/${index}.json`,
    source: '{}',
    revision: 9
  }))
  await connection.applyWorkspaceFileChanges!(changes)
  expect(calls(invoke, 'applyWorkspaceFileChanges')).toHaveLength(1)
  expect(calls(invoke, 'applyWorkspaceFileChange')).toHaveLength(0)
  expect(calls(invoke, 'applyWorkspaceFileChanges')[0]?.[0]).toMatchObject({ request: { changes } })
  await connection.dispose()
  await expect(connection.applyWorkspaceFileChanges!(changes)).rejects.toMatchObject({
    code: 'closed'
  })
})

it('orders a packed edit before viewport colors and delivers the packed reply', async () => {
  const tags: number[] = []
  const invoke = service({
    sendMessages: envelope => {
      const request = envelope.request
      if (request.type !== 'sendMessages') throw new Error('wrong request')
      const messages: Uint8Array[] = []
      for (const bytes of request.messages) {
        expect(bytes[0]).toBe(255)
        tags.push(bytes[1]!)
        if (bytes[1] === 2) messages.push(Uint8Array.of(255, 1, 7, 0, 0, 0, 0, 2, 1, 3, 0))
      }
      return { domain: 'language', response: { type: 'messages', messages, pending: false } }
    }
  })
  const connection = await openTauriLanguageServer({ projectPath: '/workspace' }, client(invoke))
  await connection.ready
  const received = vi.fn()
  const unsubscribe = connection.subscribe(received)
  const textDocument = { uri: 'file:///workspace/a.json', version: 2 }
  const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } }
  const edit = connection.commands!['textDocument/didChange']!
  expect(edit({ textDocument, contentChanges: [{ text: 'full' }] })).toBe(false)
  expect(edit({ textDocument, contentChanges: [{ text: '雪', range }] })).toBe(true)
  expect(
    connection.commands!['textDocument/semanticTokens/range']!({ textDocument, range }, 7)
  ).toBe(true)
  const complete = connection.commands!['textDocument/completion']!
  expect(complete({ textDocument, position: range.start, workDoneToken: 1 }, 8)).toBe(false)
  expect(complete({ textDocument, position: range.start }, 8)).toBe(true)
  await vi.waitFor(() =>
    expect(received).toHaveBeenCalledWith({
      id: 7,
      result: { data: Uint8Array.of(0, 2, 1, 3, 0) }
    })
  )
  // The menu lets the colors wait.
  expect(tags).toEqual([1, 3, 2])
  unsubscribe()
  await connection.dispose()
})
