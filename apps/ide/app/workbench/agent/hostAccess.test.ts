import { describe, expect, it } from 'vitest'
import { localAgentOrigin } from './hostAccess'
import { agentStream } from '../../../server/utils/agentStream'
import { readNdjson } from './ndjson'

const local = { enabled: true, remoteAddress: '127.0.0.1', host: 'localhost:3000' }
describe('local agent host boundary', () => {
  it('requires opt-in, a local socket, a local Host, and a matching browser origin', () => {
    expect(localAgentOrigin(local)).toBe('http://localhost:3000')
    expect(localAgentOrigin({ ...local, enabled: false })).toBeNull()
    expect(localAgentOrigin({ ...local, remoteAddress: '192.168.1.10' })).toBeNull()
    expect(localAgentOrigin({ ...local, host: 'attacker.example:3000' })).toBeNull()
    expect(localAgentOrigin({ ...local, origin: 'https://attacker.example' })).toBeNull()
    expect(localAgentOrigin({ ...local, fetchSite: 'cross-site' })).toBeNull()
    expect(localAgentOrigin({ ...local, host: 'localhost@attacker.example' })).toBeNull()
    expect(
      localAgentOrigin({ ...local, origin: 'http://localhost:3000', fetchSite: 'same-origin' })
    ).toBe('http://localhost:3000')
    expect(localAgentOrigin({ ...local, remoteAddress: '::1', host: '[::1]:3000' })).toBe(
      'http://[::1]:3000'
    )
  })

  it('streams a full turn and aborts its lifetime when complete', async () => {
    const control = new AbortController()
    const events: string[] = []
    const stream = agentStream(
      async send => {
        send({ type: 'text', id: 'reply', text: 'Ready', mode: 'replace' })
        send({ type: 'done' })
      },
      control,
      () => {}
    )
    await readNdjson(stream, event => events.push(event.type))
    expect(events).toEqual(['text', 'done'])
    expect(control.signal.aborted).toBe(true)
  })

  it('cancels the provider without enqueueing into a closed stream', async () => {
    const control = new AbortController()
    let finished!: () => void
    const stopped = new Promise<void>(resolve => {
      finished = resolve
    })
    const stream = agentStream(
      async (send, signal) => {
        await new Promise<void>(resolve =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
        send({ type: 'done' })
        finished()
      },
      control,
      () => {}
    )
    await stream.cancel()
    await stopped
    expect(control.signal.aborted).toBe(true)
  })
})
