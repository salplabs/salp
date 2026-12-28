import { describe, expect, it, vi } from 'vite-plus/test'
import { createLspTransport, type LspMessageBatch } from './lspTransport'
describe('diagnostics completion barrier', () => {
  it('waits for the in-flight drain and delivers the final pending batch before returning', async () => {
    const first = Promise.withResolvers<LspMessageBatch>(),
      last = Promise.withResolvers<LspMessageBatch>()
    const awaitMessages = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(last.promise)
    const transport = createLspTransport({
      isActive: () => true,
      send: async () => undefined,
      awaitMessages,
      onFailure: vi.fn()
    })
    const delivered: (string | undefined)[] = []
    transport.handlers.subscribe(message => delivered.push(message.method))
    transport.applyBatch({ messages: [], pending: true })
    let complete = false
    const waiting = transport.whenIdle().then(() => {
      complete = true
    })
    await Promise.resolve()
    first.resolve({ messages: ['{"method":"first"}'], pending: true })
    await vi.waitFor(() => expect(awaitMessages).toHaveBeenCalledTimes(2))
    expect(complete).toBe(false)
    last.resolve({ messages: ['{"method":"final"}'], pending: false })
    await waiting
    expect(delivered).toEqual(['first', 'final'])
  })
  it('includes edits admitted while analysis was draining', async () => {
    const analysis = Promise.withResolvers<LspMessageBatch>(),
      sync = Promise.withResolvers<LspMessageBatch>()
    const awaitMessages = vi
      .fn()
      .mockReturnValueOnce(analysis.promise)
      .mockResolvedValue({ messages: ['{"method":"new diagnostics"}'], pending: false })
    const send = vi.fn(() => sync.promise)
    const transport = createLspTransport({
      isActive: () => true,
      send,
      awaitMessages,
      onFailure: vi.fn()
    })
    const delivered = vi.fn()
    transport.handlers.subscribe(delivered)
    let complete = false
    const waiting = transport.whenIdle().then(() => {
      complete = true
    })
    await vi.waitFor(() => expect(awaitMessages).toHaveBeenCalledOnce())
    transport.handlers.send('{}', {
      method: 'textDocument/didChange',
      uri: 'file:///BP/entity.json'
    })
    analysis.resolve({ messages: [], pending: false })
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    expect(complete).toBe(false)
    sync.resolve({ messages: [], pending: true })
    await waiting
    expect(delivered).toHaveBeenCalledWith({ method: 'new diagnostics' })
  })
  it('rejects failed analysis and retired connections instead of returning clean diagnostics', async () => {
    const onFailure = vi.fn()
    const transport = createLspTransport({
      isActive: () => true,
      send: async () => undefined,
      awaitMessages: async () => {
        throw new Error('worker failed')
      },
      onFailure
    })
    await expect(transport.whenIdle()).rejects.toThrow('worker failed')
    expect(onFailure).toHaveBeenCalledOnce()
    const gate = Promise.withResolvers<LspMessageBatch>()
    const retired = createLspTransport({
      isActive: () => true,
      send: async () => undefined,
      awaitMessages: () => gate.promise,
      onFailure
    })
    const waiting = retired.whenIdle()
    await Promise.resolve()
    retired.stop()
    gate.resolve({ messages: [], pending: false })
    await expect(waiting).rejects.toThrow('connection changed')
  })

  it('coalesces overlapping listen requests into one awaitMessages drain', async () => {
    const first = Promise.withResolvers<LspMessageBatch>()
    const second = Promise.withResolvers<LspMessageBatch>()
    const awaitMessages = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const transport = createLspTransport({
      isActive: () => true,
      send: async () => undefined,
      awaitMessages,
      onFailure: vi.fn()
    })
    const delivered: (string | undefined)[] = []
    transport.handlers.subscribe(message => delivered.push(message.method))
    const firstListen = transport.listen()
    const secondListen = transport.listen()
    expect(secondListen).toBe(firstListen)
    expect(awaitMessages).toHaveBeenCalledOnce()
    first.resolve({ messages: ['{"method":"a"}'], pending: false })
    await vi.waitFor(() => expect(awaitMessages).toHaveBeenCalledTimes(2))
    second.resolve({ messages: ['{"method":"b"}'], pending: false })
    await firstListen
    expect(delivered).toEqual(['a', 'b'])
  })

  it('hands an answer only to the request that waits for it', async () => {
    const transport = createLspTransport({
      isActive: () => true,
      send: async () => undefined,
      awaitMessages: async () => ({ messages: [], pending: false }),
      onFailure: vi.fn()
    })
    const everyone = vi.fn()
    const answered = vi.fn()
    transport.handlers.subscribe(everyone)
    transport.handlers.expectAnswer('ide-1', answered)
    transport.applyBatch({ messages: ['{"id":"ide-1","result":1}', '{"id":1}'], pending: false })
    expect(answered.mock.calls).toEqual([[{ id: 'ide-1', result: 1 }]])
    expect(everyone.mock.calls).toEqual([[{ id: 1 }]])
  })
})
