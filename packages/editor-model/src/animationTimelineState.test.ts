import { describe, expect, it } from 'vite-plus/test'
import {
  posePopoverMatchesSelection,
  timelinePopoverKey,
  timelineTimesEqual
} from './animationTimelineState'

describe('animation timeline popover state', () => {
  it('keeps pose and event identities distinct', () => {
    expect(timelinePopoverKey({ kind: 'pose', bone: 'arm', channel: 'rotation', time: 0.5 })).toBe(
      'pose:arm:rotation:0.5'
    )
    expect(timelinePopoverKey({ kind: 'event', track: 'timeline', time: 0.5 })).toBe(
      'event:timeline:0.5'
    )
  })

  it('matches focused pose popovers only to the same bone and time', () => {
    const popover = { kind: 'pose' as const, bone: 'arm', channel: 'rotation' as const, time: 1 }
    expect(
      posePopoverMatchesSelection(popover, { bone: 'arm', channel: 'rotation', time: 1 })
    ).toBe(true)
    expect(
      posePopoverMatchesSelection(popover, { bone: 'arm', channel: 'position', time: 1 })
    ).toBe(true)
    expect(posePopoverMatchesSelection(popover, { bone: 'leg', time: 1 })).toBe(false)
    expect(posePopoverMatchesSelection(popover, { bone: 'arm', time: 2 })).toBe(false)
    expect(posePopoverMatchesSelection(popover, null)).toBe(false)
    expect(
      posePopoverMatchesSelection(
        { kind: 'event', track: 'timeline', time: 1 },
        { bone: 'arm', time: 1 }
      )
    ).toBe(false)
  })

  it('uses a small numeric tolerance for timeline timestamps', () => {
    expect(timelineTimesEqual(1, 1.0000005)).toBe(true)
    expect(timelineTimesEqual(1, 1.00001)).toBe(false)
  })
})
