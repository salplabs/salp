import { describe, expect, it, vi } from 'vite-plus/test'
import { createSteeringBroker } from './steering'
import { parseSteerRequest } from './protocol'

const request = {
  clientTurnId: 'operation',
  messageId: 'message',
  prompt: 'Focus here',
  context: null
}
describe('active-turn steering admission', () => {
  it('deduplicates acknowledged messages and revokes cancelled or replaced operations', async () => {
    const broker = createSteeringBroker()
    const control = new AbortController()
    const send = vi.fn(async () => true)
    const release = broker.register('operation', send, control.signal)
    expect(await Promise.all([broker.steer(request), broker.steer(request)])).toEqual([true, true])
    expect(send).toHaveBeenCalledOnce()
    expect(await broker.steer({ ...request, clientTurnId: 'other' })).toBe(false)
    control.abort()
    expect(await broker.steer(request)).toBe(false)
    const next = vi.fn(async () => true)
    broker.register('operation', next, new AbortController().signal)
    release()
    expect(await broker.steer(request)).toBe(true)
    expect(next).toHaveBeenCalledOnce()
  })

  it('validates bounded operation/message identifiers and allows a rejected message to be retried', async () => {
    expect(parseSteerRequest({ ...request, prompt: ' ' })).toBeNull()
    expect(parseSteerRequest({ ...request, clientTurnId: 'x'.repeat(129) })).toBeNull()
    expect(parseSteerRequest({ ...request, context: {} })).toBeNull()
    expect(parseSteerRequest(request)).toEqual(request)
    const broker = createSteeringBroker()
    const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    broker.register('operation', send, new AbortController().signal)
    expect(await broker.steer(request)).toBe(false)
    expect(await broker.steer(request)).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
  })
})
