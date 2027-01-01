import { describe, expect, it } from 'vite-plus/test'
import { timelinePopoverKey, timelineTimesEqual } from './animationTimelineState'

describe('animation timeline popover state', () => {
  it('keeps pose and event identities distinct', () => {
    expect(timelinePopoverKey({ kind: 'pose', bone: 'arm', channel: 'rotation', time: 0.5 })).toBe(
      'pose:arm:rotation:0.5'
    )
    expect(timelinePopoverKey({ kind: 'event', track: 'timeline', time: 0.5 })).toBe(
      'event:timeline:0.5'
    )
  })

  it('uses a small numeric tolerance for timeline timestamps', () => {
    expect(timelineTimesEqual(1, 1.0000005)).toBe(true)
    expect(timelineTimesEqual(1, 1.00001)).toBe(false)
  })
})
