import { describe, expect, it, vi } from 'vite-plus/test'
import type { ServerMessage } from '@salpland/lsp-client'
import { LspSendQueue } from './lspQueue'

/** What a client says about a message when it sends it. */
function send(queue: LspSendQueue, message: string): void {
  const { method, id, params } = JSON.parse(message)
  queue.send(message, { method, id: id ?? params?.id, uri: params?.textDocument?.uri })
}

function blockedQueue() {
  const { promise: syncReleased, resolve: releaseSync } = Promise.withResolvers<void>()
  const executed: string[][] = []
  const responses: ServerMessage[] = []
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

    send(queue, '{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await Promise.resolve()
    send(queue, '{"jsonrpc":"2.0","id":2,"method":"textDocument/documentLink"}')
    send(queue, '{"jsonrpc":"2.0","method":"textDocument/didChange"}')
    send(queue, '{"jsonrpc":"2.0","id":3,"method":"textDocument/completion"}')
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

    send(queue, '{"jsonrpc":"2.0","method":"textDocument/didChange"}')
    send(queue, '{"jsonrpc":"2.0","id":3,"method":"textDocument/completion"}')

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

    send(queue, '{"jsonrpc":"2.0","id":3,"method":"textDocument/completion"}')
    send(queue, '{"jsonrpc":"2.0","method":"textDocument/didChange"}')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([['textDocument/completion', 'textDocument/didChange']])
  })

  it('settles a cancelled queued request without sending it to the host', async () => {
    const { queue, executed, responses, releaseSync } = blockedQueue()

    send(queue, '{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await Promise.resolve()
    send(queue, '{"jsonrpc":"2.0","id":8,"method":"textDocument/semanticTokens/full"}')
    send(queue, '{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":8}}')
    releaseSync()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([['initialize']])
    expect(responses).toEqual([
      {
        id: 8,
        error: { code: -32800, message: 'Request cancelled before dispatch' }
      }
    ])
  })

  it('keeps the requests of two editors that show the same file', async () => {
    const { queue, executed, responses, releaseSync } = blockedQueue()
    const request = (id: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'textDocument/inlayHint',
        params: { textDocument: { uri: 'file:///w/a.json' } }
      })

    send(queue, '{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await Promise.resolve()
    send(queue, request(8))
    send(queue, request(9))
    releaseSync()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([
      ['initialize'],
      ['textDocument/inlayHint'],
      ['textDocument/inlayHint']
    ])
    expect(responses).toEqual([])
  })

  it('sends background requests one at a time', async () => {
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

    send(queue, request(1, 'textDocument/semanticTokens/range'))
    send(queue, request(2, 'textDocument/foldingRange'))
    send(queue, request(3, 'textDocument/documentLink'))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed).toEqual([
      ['textDocument/semanticTokens/range'],
      ['textDocument/foldingRange'],
      ['textDocument/documentLink']
    ])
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
    send(queue, '{"jsonrpc":"2.0","id":"hover","method":"textDocument/hover"}')
    await new Promise(resolve => setTimeout(resolve, 0))
    send(queue, '{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":"hover"}}')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(executed.map(message => JSON.parse(message).method)).toEqual([
      'textDocument/hover',
      '$/cancelRequest'
    ])
    expect(onResponse).not.toHaveBeenCalled()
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

      send(queue, '{"jsonrpc":"2.0","id":1,"method":"textDocument/foldingRange"}')
      await vi.advanceTimersByTimeAsync(0)
      send(queue, '{"jsonrpc":"2.0","id":2,"method":"textDocument/completion"}')
      await vi.advanceTimersByTimeAsync(25)

      expect(failures).toHaveLength(1)
      expect(failures[0]?.message).toContain('transport stalled')
      expect(queue.queuedCount).toBe(0)
      expect(executed).toHaveLength(1)

      send(queue, '{"jsonrpc":"2.0","id":3,"method":"textDocument/hover"}')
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
    send(queue, didChange(2))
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
    send(queue, didChange(2))
    await expect(queue.whenSynchronized()).rejects.toThrow('host gone')
  })
})
