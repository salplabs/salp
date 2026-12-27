import { describe, expect, it, vi } from 'vite-plus/test'
import { LspSendQueue, lspMessagePriority } from './lspQueue'

function blockedQueue() {
  const { promise: syncReleased, resolve: releaseSync } = Promise.withResolvers<void>()
  const executed: string[][] = []
  const responses: string[] = []
  const queue = new LspSendQueue(
    async messages => {
      executed.push(messages.map(message => (JSON.parse(message) as { method: string }).method))
      if (executed.length === 1) await syncReleased
    },
    { onResponse: response => responses.push(response) }
  )
  return { queue, executed, responses, releaseSync }
}
describe('LspSendQueue', () => {
  it('prioritizes interactive requests behind the sync barrier', async () => {
    const { promise: syncReleased, resolve: releaseSync } = Promise.withResolvers<void>()
    const executed: string[][] = []
    const queue = new LspSendQueue(
      async messages => {
        executed.push(messages.map(message => (JSON.parse(message) as { method: string }).method))
        if (executed.length === 1) await syncReleased
      },
      { onResponse: vi.fn() }
    )

    queue.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await Promise.resolve()
    queue.send('{"jsonrpc":"2.0","id":2,"method":"textDocument/documentLink"}')
    queue.send('{"jsonrpc":"2.0","method":"textDocument/didChange"}')
    queue.send('{"jsonrpc":"2.0","id":3,"method":"textDocument/completion"}')
    await Promise.resolve()
    expect(executed).toEqual([['initialize']])

    releaseSync()
    await new Promise(resolve => setTimeout(resolve, 0))
    // didChange + completion share one batched IPC hop. documentLink uses a
    // separate background call so it cannot delay the completion response.
    expect(executed).toEqual([
      ['initialize'],
      ['textDocument/didChange', 'textDocument/completion'],
      ['textDocument/documentLink']
    ])
  })

  it('batches same-turn synchronization and completion into one host call', async () => {
    const executed: string[][] = []
    const queue = new LspSendQueue(
      async messages => {
        executed.push(messages.map(message => (JSON.parse(message) as { method: string }).method))
      },
      { onResponse: vi.fn() }
    )

    queue.send('{"jsonrpc":"2.0","method":"textDocument/didChange"}')
    queue.send('{"jsonrpc":"2.0","id":3,"method":"textDocument/completion"}')

    expect(executed).toEqual([])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(executed).toEqual([['textDocument/didChange', 'textDocument/completion']])
  })

  it('does not move later synchronization ahead of an issued request', async () => {
    const executed: string[][] = []
    const queue = new LspSendQueue(
      async messages => {
        executed.push(messages.map(message => (JSON.parse(message) as { method: string }).method))
      },
      { onResponse: vi.fn() }
    )

    queue.send('{"jsonrpc":"2.0","id":3,"method":"textDocument/completion"}')
    queue.send('{"jsonrpc":"2.0","method":"textDocument/didChange"}')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([['textDocument/completion', 'textDocument/didChange']])
  })

  it('settles a cancelled queued request without sending it to the host', async () => {
    const { queue, executed, responses, releaseSync } = blockedQueue()

    queue.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await Promise.resolve()
    queue.send('{"jsonrpc":"2.0","id":8,"method":"textDocument/semanticTokens/full"}')
    queue.send('{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":8}}')
    releaseSync()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([['initialize']])
    expect(responses.map(response => JSON.parse(response))).toEqual([
      {
        jsonrpc: '2.0',
        id: 8,
        error: { code: -32800, message: 'Request cancelled before dispatch' }
      }
    ])
  })

  it('supersedes queued background work for the same URI without a host round trip', async () => {
    const { queue, executed, responses, releaseSync } = blockedQueue()
    const semanticFor = (id: number, uri: string) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'textDocument/semanticTokens/full',
        params: { textDocument: { uri } }
      })

    queue.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await Promise.resolve()
    queue.send(semanticFor(8, 'file:///w/a.json'))
    // Only the latest queued request for this document reaches the server.
    queue.send(semanticFor(9, 'file:///w/a.json'))
    // Different document: unaffected by superseding.
    queue.send(semanticFor(10, 'file:///w/b.json'))
    releaseSync()
    await new Promise(resolve => setTimeout(resolve, 0))

    const delivered = executed.flat()
    expect(delivered.filter(method => method === 'textDocument/semanticTokens/full')).toHaveLength(
      2
    )
    const cancels = delivered.filter(method => method === '$/cancelRequest')
    expect(cancels).toHaveLength(0)
    expect(responses.map(response => JSON.parse(response).id)).toEqual([8])
  })

  it('does not let one background feature supersede another for the same uri', async () => {
    const executed: string[][] = []
    const queue = new LspSendQueue(
      async messages => {
        executed.push(messages.map(message => (JSON.parse(message) as { method: string }).method))
      },
      { onResponse: vi.fn() }
    )
    const request = (id: number, method: string) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: { textDocument: { uri: 'file:///w/a.json' } }
      })

    queue.send(request(1, 'textDocument/semanticTokens/range'))
    queue.send(request(2, 'textDocument/foldingRange'))
    queue.send(request(3, 'textDocument/documentLink'))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([
      ['textDocument/semanticTokens/range'],
      ['textDocument/foldingRange'],
      ['textDocument/documentLink']
    ])
  })

  it('bounds a typing burst to the latest background request with every superseded promise settled', async () => {
    const executed: string[][] = []
    const responses: string[] = []
    const queue = new LspSendQueue(
      async messages => {
        executed.push(messages)
      },
      {
        onResponse: response => responses.push(response)
      }
    )
    for (let id = 1; id <= 100; id++) {
      queue.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'textDocument/semanticTokens/range',
          params: { textDocument: { uri: 'file:///w/a.json' } }
        })
      )
    }
    expect(queue.queuedCount).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed.flat().map(message => JSON.parse(message).id)).toEqual([100])
    expect(responses.map(response => JSON.parse(response).id)).toEqual(
      Array.from({ length: 99 }, (_, index) => index + 1)
    )
    expect(responses.every(response => JSON.parse(response).error.code === -32800)).toBe(true)
  })

  it('forwards cancellation when the request has already reached the host', async () => {
    const executed: string[] = []
    const onResponse = vi.fn()
    const queue = new LspSendQueue(
      async messages => {
        executed.push(...messages)
      },
      { onResponse }
    )
    queue.send('{"jsonrpc":"2.0","id":"hover","method":"textDocument/hover"}')
    await new Promise(resolve => setTimeout(resolve, 0))
    queue.send('{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":"hover"}}')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed.map(message => JSON.parse(message).method)).toEqual([
      'textDocument/hover',
      '$/cancelRequest'
    ])
    expect(onResponse).not.toHaveBeenCalled()
  })

  it('classifies document sync and semantic work separately', () => {
    expect(lspMessagePriority('{"method":"textDocument/didChange"}')).toBe('sync')
    expect(lspMessagePriority('{"method":"textDocument/completion"}')).toBe('interactive')
    expect(lspMessagePriority('{"method":"textDocument/semanticTokens/range"}')).toBe('background')
    expect(lspMessagePriority('{"method":"textDocument/foldingRange"}')).toBe('background')
  })

  it('fails once and drops queued work when a host call stalls', async () => {
    vi.useFakeTimers()
    try {
      const failures: Error[] = []
      const executed: string[][] = []
      const queue = new LspSendQueue(
        async messages => {
          executed.push(messages)
          await new Promise<void>(() => {})
        },
        {
          onResponse: vi.fn(),
          executionTimeoutMs: 25,
          onFailure: error => failures.push(error)
        }
      )

      queue.send('{"jsonrpc":"2.0","id":1,"method":"textDocument/foldingRange"}')
      await vi.advanceTimersByTimeAsync(0)
      queue.send('{"jsonrpc":"2.0","id":2,"method":"textDocument/completion"}')
      await vi.advanceTimersByTimeAsync(25)

      expect(failures).toHaveLength(1)
      expect(failures[0]?.message).toContain('transport stalled')
      expect(queue.pendingCount).toBe(0)
      expect(executed).toHaveLength(1)

      queue.send('{"jsonrpc":"2.0","id":3,"method":"textDocument/hover"}')
      await vi.runAllTimersAsync()
      expect(executed).toHaveLength(1)
      expect(failures).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('LspSendQueue.whenSynchronized', () => {
  const didChange = (version: number) =>
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: { textDocument: { uri: 'file:///a.json', version }, contentChanges: [] }
    })

  it('waits for queued document sync and ignores later edits', async () => {
    const delivered: string[][] = []
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const queue = new LspSendQueue(
      async messages => {
        await gate
        delivered.push(messages)
      },
      { onResponse: () => {} }
    )
    await expect(queue.whenSynchronized()).resolves.toBeUndefined()
    queue.send(didChange(2))
    let synced = false
    const barrier = queue.whenSynchronized().then(() => {
      synced = true
    })
    await Promise.resolve()
    expect(synced).toBe(false)
    release()
    await barrier
    expect(delivered.flat()).toContain(didChange(2))
  })

  it('rejects waiters when the queue fails', async () => {
    const queue = new LspSendQueue(
      async () => {
        throw new Error('host gone')
      },
      { onResponse: () => {} }
    )
    queue.send(didChange(2))
    await expect(queue.whenSynchronized()).rejects.toThrow('host gone')
  })
})
