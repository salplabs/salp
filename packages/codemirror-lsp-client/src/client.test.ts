import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { LSPClient, type Transport } from './client'
import { definitionTargets } from './definition'

class TestTransport implements Transport {
  sent: string[] = []
  subscribers = new Set<(value: string) => void>()

  send(message: string): void {
    this.sent.push(message)
  }

  subscribe(handler: (value: string) => void): void {
    this.subscribers.add(handler)
  }

  unsubscribe(handler: (value: string) => void): void {
    this.subscribers.delete(handler)
  }

  respond(id: number, result: unknown): void {
    const message = JSON.stringify({ jsonrpc: '2.0', id, result })
    for (const handler of this.subscribers) handler(message)
  }

  request(index: number): { id: number; method: string } {
    return JSON.parse(this.sent[index]!) as { id: number; method: string }
  }
}

async function connectedClient(): Promise<{ client: LSPClient; transport: TestTransport }> {
  const client = new LSPClient()
  const transport = new TestTransport()
  client.connect(transport)
  const initialize = transport.request(0)
  transport.respond(initialize.id, { capabilities: { textDocumentSync: 2 } })
  await client.initializing
  return { client, transport }
}

afterEach(() => vi.useRealTimers())

describe('LSPClient lifecycle', () => {
  it('ignores notifications and server requests queued by a replaced connection', async () => {
    const diagnostics = vi.fn().mockReturnValue(true)
    const client = new LSPClient({
      notificationHandlers: { 'textDocument/publishDiagnostics': diagnostics }
    })
    const transport = new TestTransport()
    client.connect(transport)
    const oldListener = [...transport.subscribers][0]!
    transport.respond(transport.request(0).id, { capabilities: {} })
    await client.initializing

    client.connect(transport)
    transport.respond(transport.request(2).id, { capabilities: {} })
    await client.initializing
    const sent = transport.sent.length
    oldListener(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { diagnostics: [] }
      })
    )
    oldListener(
      JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'workspace/configuration', params: {} })
    )

    expect(diagnostics).not.toHaveBeenCalled()
    expect(transport.sent).toHaveLength(sent)
    client.disconnect()
  })

  it('preserves capability arrays when extensions override the default values', async () => {
    const client = new LSPClient({
      extensions: [
        {
          clientCapabilities: {
            textDocument: { completion: { completionItem: { documentationFormat: ['plaintext'] } } }
          }
        }
      ]
    })
    const transport = new TestTransport()
    client.connect(transport)
    const initialize = JSON.parse(transport.sent[0]!)
    expect(
      initialize.params.capabilities.textDocument.completion.completionItem.documentationFormat
    ).toEqual(['plaintext'])
    transport.respond(initialize.id, { capabilities: {} })
    await client.initializing
    client.disconnect()
  })

  it('clears the disposed transport and rejects pending requests', async () => {
    const { client, transport } = await connectedClient()
    const request = client.request('textDocument/hover', {
      textDocument: { uri: 'file:///project/a.json' },
      position: { line: 0, character: 0 }
    })
    await Promise.resolve()

    client.disconnect()

    await expect(request).rejects.toThrow('Language server disconnected')
    expect(client.connected).toBe(false)
    expect(transport.subscribers.size).toBe(0)
    await expect(client.request('textDocument/hover', {})).rejects.toThrow('Client not connected')
  })

  it('reinitializes when a connected transport is replaced', async () => {
    const { client, transport: first } = await connectedClient()
    const second = new TestTransport()

    client.connect(second)
    const initialize = second.request(0)
    expect(initialize.method).toBe('initialize')
    second.respond(initialize.id, { capabilities: { hoverProvider: true } })
    await client.initializing

    expect(first.subscribers.size).toBe(0)
    expect(second.subscribers.size).toBe(1)
    expect(client.connected).toBe(true)
    expect(client.serverCapabilities?.hoverProvider).toBe(true)
  })

  it('cancels a timed-out request so it cannot keep blocking server work', async () => {
    vi.useFakeTimers()
    const client = new LSPClient({ timeout: 25 })
    const transport = new TestTransport()
    client.connect(transport)
    const initialize = transport.request(0)
    transport.respond(initialize.id, { capabilities: { hoverProvider: true } })
    await client.initializing

    const hover = client.request('textDocument/hover', {
      textDocument: { uri: 'file:///project/a.json' },
      position: { line: 0, character: 0 }
    })
    await Promise.resolve()
    const request = transport.request(2)
    expect(request.method).toBe('textDocument/hover')
    const rejected = expect(hover).rejects.toMatchObject({
      name: 'LSPRequestTimeoutError',
      method: 'textDocument/hover'
    })

    await vi.advanceTimersByTimeAsync(25)
    await rejected
    await Promise.resolve()
    const cancel = transport.sent
      .map(message => JSON.parse(message) as { method?: string; params?: { id?: number } })
      .find(message => message.method === '$/cancelRequest')
    expect(cancel?.params?.id).toBe(request.id)
  })

  it('rejects initialization and waiting requests when a connection is replaced', async () => {
    const client = new LSPClient()
    client.connect(new TestTransport())
    const oldInitialization = expect(client.initializing).rejects.toThrow('connection replaced')
    const oldRequest = expect(client.request('textDocument/hover', {})).rejects.toThrow(
      'connection replaced'
    )

    const replacement = new TestTransport()
    client.connect(replacement)
    replacement.respond(replacement.request(0).id, { capabilities: {} })

    await Promise.all([oldInitialization, oldRequest, client.initializing])
    expect(replacement.sent.map(message => JSON.parse(message).method)).toEqual([
      'initialize',
      'initialized'
    ])
    client.disconnect()
  })

  it('does not send old queued requests or notifications to a reconnected transport', async () => {
    const { client, transport } = await connectedClient()
    const hover = expect(client.request('textDocument/hover', {})).rejects.toThrow(
      'connection replaced'
    )
    client.notification('textDocument/didChange', { textDocument: { uri: 'file:///old.json' } })

    // Reusing the same transport must still invalidate the previous generation.
    client.connect(transport)
    expect(client.serverCapabilities).toBeNull()
    transport.respond(transport.request(2).id, { capabilities: {} })
    await Promise.all([hover, client.initializing])

    expect(transport.sent.map(message => JSON.parse(message).method)).toEqual([
      'initialize',
      'initialized',
      'initialize',
      'initialized'
    ])
    client.disconnect()
  })

  it('cancels a request waiting for initialization without ever dispatching it', async () => {
    const client = new LSPClient()
    const transport = new TestTransport()
    client.connect(transport)
    const params = { textDocument: { uri: 'file:///a.json' } }
    const request = client.request('textDocument/foldingRange', params)
    const cancelled = expect(request).rejects.toMatchObject({ name: 'LSPRequestCancelledError' })

    client.cancelRequest(params)
    await cancelled
    transport.respond(transport.request(0).id, { capabilities: {} })
    await client.initializing
    await Promise.resolve()

    expect(transport.sent.map(message => JSON.parse(message).method)).toEqual([
      'initialize',
      'initialized'
    ])
    client.disconnect()
  })

  it('settles sent cancellation immediately and ignores the late server response', async () => {
    const { client, transport } = await connectedClient()
    const params = { textDocument: { uri: 'file:///a.json' } }
    const request = client.request('textDocument/foldingRange', params)
    await Promise.resolve()
    const requestId = transport.request(2).id
    const cancelled = expect(request).rejects.toMatchObject({ name: 'LSPRequestCancelledError' })
    client.cancelRequest(params)
    await cancelled

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      transport.respond(requestId, [])
      expect(warning).not.toHaveBeenCalled()
      expect(JSON.parse(transport.sent[3]!)).toMatchObject({
        method: '$/cancelRequest',
        params: { id: requestId }
      })
    } finally {
      warning.mockRestore()
      client.disconnect()
    }
  })
})

describe('definition normalization', () => {
  it('supports multiple LocationLinks and prefers targetSelectionRange', () => {
    const range = (line: number) => ({
      start: { line, character: 0 },
      end: { line, character: 2 }
    })
    expect(
      definitionTargets([
        { targetUri: 'file:///one.json', targetRange: range(1), targetSelectionRange: range(2) },
        { targetUri: 'file:///two.json', targetRange: range(3), targetSelectionRange: range(4) }
      ])
    ).toEqual([
      { uri: 'file:///one.json', range: range(2) },
      { uri: 'file:///two.json', range: range(4) }
    ])
  })
})
