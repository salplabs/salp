import { afterEach, describe, expect, it, vi } from 'vitest'
import { IllegalPhaseTransition } from '@salplabs/task-queue'
import {
  beginWorldStream,
  disposeWorldStream,
  finishWorldStream,
  initialWorldStream,
  queueWorldStream,
  worldStreamIsCurrent
} from './worldStreamState'

describe('world stream control', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('queues a frame, runs, and re-queues when a pass is requested mid-stream', () => {
    const state = initialWorldStream()
    const schedule = vi.fn((_run: () => void) => 0)
    vi.stubGlobal('requestAnimationFrame', schedule)
    const run = vi.fn()
    queueWorldStream(state, run)
    queueWorldStream(state, run)
    expect(schedule).toHaveBeenCalledOnce()
    schedule.mock.calls[0]![0]()
    expect(run).toHaveBeenCalledOnce()
    expect(state.frame).toBeNull()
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
    const token = beginWorldStream(state)
    expect(token).not.toBeNull()
    disposeWorldStream(state)
    const schedule = vi.fn()
    vi.stubGlobal('requestAnimationFrame', schedule)
    queueWorldStream(state, vi.fn())
    expect(schedule).not.toHaveBeenCalled()
    expect(beginWorldStream(state)).toBe(null)
    expect(finishWorldStream(state)).toBe(false)
    expect(worldStreamIsCurrent(state, token!)).toBe(false)
  })

  it('rejects finishing when idle', () => {
    const state = initialWorldStream()
    expect(() => finishWorldStream(state)).toThrow(IllegalPhaseTransition)
  })
})
