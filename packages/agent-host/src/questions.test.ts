import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { createQuestionBroker, parseAskUser } from './questions'
import type { AgentEvent } from './protocol'

const questions = [
  {
    id: 'namespace',
    question: 'Which namespace?',
    options: [{ label: 'forest', description: 'Forest assets' }],
    secret: false
  }
]
afterEach(() => vi.useRealTimers())

describe('shared user input lifecycle', () => {
  it('returns a real free-text answer using a stable request and question ID', async () => {
    const broker = createQuestionBroker()
    const events: AgentEvent[] = []
    const pending = broker.request(
      questions,
      event => events.push(event),
      new AbortController().signal
    )
    const first = events[0]!
    if (first.type !== 'input') throw new Error('Missing question')
    expect(first.questions).toEqual(questions)
    expect(broker.complete(first.requestId, {})).toBe(false)
    expect(broker.complete(first.requestId, { namespace: { answers: [''] } })).toBe(false)
    expect(broker.complete(first.requestId, { namespace: { answers: ['meadow'] } })).toBe(true)
    expect(await pending).toEqual({
      requestId: first.requestId,
      status: 'answered',
      answers: { namespace: { answers: ['meadow'] } }
    })
    expect(events[1]).toEqual({
      type: 'inputResolved',
      requestId: first.requestId,
      status: 'answered'
    })
    expect(broker.complete(first.requestId, { namespace: { answers: ['forest'] } })).toBe(false)
  })

  it.each(['skipped', 'cancelled'] as const)(
    'returns explicit %s without a default answer',
    async status => {
      const broker = createQuestionBroker()
      let id = ''
      const pending = broker.request(
        questions,
        event => {
          if (event.type === 'input') id = event.requestId
        },
        new AbortController().signal
      )
      expect(broker.complete(id, { status })).toBe(true)
      expect(await pending).toEqual({ requestId: id, status })
    }
  )

  it('outlives the project-tool timeout and explicitly expires without selecting an option', async () => {
    vi.useFakeTimers()
    const broker = createQuestionBroker()
    const emit = vi.fn()
    let resolved = false
    const pending = broker.request(questions, emit, new AbortController().signal).then(result => {
      resolved = true
      return result
    })
    await vi.advanceTimersByTimeAsync(120_001)
    expect(resolved).toBe(false)
    await vi.advanceTimersByTimeAsync(780_000)
    expect(await pending).toMatchObject({ status: 'expired' })
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'inputResolved', status: 'expired' })
    )
  })

  it('releases stopped requests and rejects stale answers without resuming a replacement', async () => {
    const broker = createQuestionBroker()
    const old = new AbortController()
    const events: AgentEvent[] = []
    const pending = broker.request(questions, event => events.push(event), old.signal)
    const first = events[0]!
    if (first.type !== 'input') throw new Error('Missing question')
    old.abort()
    expect(await pending).toMatchObject({ status: 'cancelled' })
    const next = broker.request(
      questions,
      event => events.push(event),
      new AbortController().signal
    )
    const current = events[2]!
    if (current.type !== 'input') throw new Error('Missing replacement question')
    expect(current.requestId).not.toBe(first.requestId)
    expect(broker.complete(first.requestId, { namespace: { answers: ['wrong turn'] } })).toBe(false)
    expect(broker.complete(current.requestId, { namespace: { answers: ['forest'] } })).toBe(true)
    expect(await next).toMatchObject({
      status: 'answered',
      answers: { namespace: { answers: ['forest'] } }
    })
  })

  it('validates concise free-text and choice questions without implicit defaults', () => {
    expect(parseAskUser({ question: 'Which namespace?' })).toMatchObject({
      id: 'question',
      options: []
    })
    expect(
      parseAskUser({ question: 'Which namespace?', options: [{ label: 'Forest' }] })
    ).toMatchObject({ options: [{ label: 'Forest', description: '' }] })
    for (const input of [
      { question: '' },
      { question: 'x', options: 'forest' },
      { question: 'x', options: [{ label: 'a' }, { label: 'a' }] }
    ])
      expect(parseAskUser(input)).toBeNull()
  })
})
