import type { AnimationTransformChannel } from './animationTimelineModel'

export type TimelinePopoverIdentity =
  | {
      kind: 'pose'
      bone: string
      time: number
      channel?: AnimationTransformChannel
      clusterBones?: string[]
      clusterScope?: 'all' | 'channel'
    }
  | { kind: 'event'; track: string; time: number }

type TimelinePoseSelection = {
  bone: string
  time: number
  channel?: AnimationTransformChannel
} | null

export function timelinePopoverKey(popover: TimelinePopoverIdentity): string {
  if (popover.kind === 'pose')
    return `pose:${popover.bone}:${popover.channel ?? 'all'}:${popover.time}`
  return `event:${popover.track}:${popover.time}`
}

export function timelineTimesEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6
}

export function posePopoverMatchesSelection(
  popover: TimelinePopoverIdentity | null,
  selection: TimelinePoseSelection
): boolean {
  return (
    popover?.kind === 'pose' &&
    selection != null &&
    popover.bone === selection.bone &&
    timelineTimesEqual(popover.time, selection.time)
  )
}
