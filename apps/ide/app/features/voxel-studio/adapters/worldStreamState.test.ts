import { describe, expect, it } from 'vitest'
import { IllegalPhaseTransition } from '@salpland/task-queue'
import {
  beginWorldStream,
  clearWorldStreamFrame,
  disposeWorldStream,
  finishWorldStream,
  initialWorldStream,
  queueWorldStream,
  worldStreamIsCurrent
} from './worldStreamState'

describe('world stream control', () => {
  it('queues a frame, runs, and re-queues when a pass is requested mid-stream', () => {
    const state = initialWorldStream()
    expect(queueWorldStream(state)).toBe(true)
    expect(queueWorldStream(state)).toBe(false)
    clearWorldStreamFrame(state)
    const token = beginWorldStream(state)
    expect(token).not.toBeNull()
    expect(worldStreamIsCurrent(state, token!)).toBe(true)
    expect(beginWorldStream(state)).toBe(null)
    expect(finishWorldStream(state)).toBe(true)
    expect(beginWorldStream(state)).toBe(token)
    expect(finishWorldStream(state)).toBe(false)
  })

  it('ignores work after dispose', () => {
    const state = initialWorldStream()
    clearWorldStreamFrame(state)
    const token = beginWorldStream(state)
    expect(token).not.toBeNull()
    disposeWorldStream(state)
    expect(queueWorldStream(state)).toBe(false)
    expect(beginWorldStream(state)).toBe(null)
    expect(finishWorldStream(state)).toBe(false)
    expect(worldStreamIsCurrent(state, token!)).toBe(false)
  })

  it('rejects finishing when idle', () => {
    const state = initialWorldStream()
    expect(() => finishWorldStream(state)).toThrow(IllegalPhaseTransition)
  })
})
