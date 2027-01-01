import { createMemo } from '@solidjs/signals'
import {
  animationChannelLanes,
  animationEventTimeline,
  keyframeTimesFromClip,
  type AnimationTransformChannel
} from '@salplabs/editor-model'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'

/** The selected clip, and the rows the timeline draws for it. */
export function createActiveClip({
  selectedAnimation,
  animationDocument,
  bones,
  isElementLocked
}: Pick<
  ModelAnimationBindingOptions,
  'selectedAnimation' | 'animationDocument' | 'bones' | 'isElementLocked'
>) {
  const clip = createMemo(() => {
    const id = selectedAnimation()
    return (id && animationDocument()?.animations[id]) || null
  })
  const keyframeTimes = createMemo(() => {
    const current = clip()
    return current ? keyframeTimesFromClip(current) : []
  })
  const channelLanes = createMemo(() => animationChannelLanes(clip()))
  const boneOptions = createMemo(() =>
    bones().map(bone => ({ name: bone.name, locked: isElementLocked(bone.name) }))
  )
  /** One entry for each bone and time that has a key, with the channels keyed there. */
  const poseDetails = createMemo(() => {
    const details = new Map<string, { bone: string; time: number; channels: Set<string> }>()
    for (const lane of channelLanes()) {
      for (const marker of lane.markers) {
        for (const bone of marker.bones) {
          const key = `${bone}:${marker.time}`
          const detail = details.get(key) ?? {
            bone,
            time: marker.time,
            channels: new Set<string>()
          }
          detail.channels.add(lane.channel)
          details.set(key, detail)
        }
      }
    }
    return [...details.values()]
      .sort((a, b) => a.time - b.time || a.bone.localeCompare(b.bone))
      .map(detail => ({
        bone: detail.bone,
        time: detail.time,
        channels: [...detail.channels],
        preferredChannel: [...detail.channels].find(
          channel => channel === 'position' || channel === 'rotation' || channel === 'scale'
        ) as AnimationTransformChannel | undefined,
        locked: isElementLocked(detail.bone)
      }))
  })
  const timeline = createMemo(() => animationEventTimeline(clip()))
  const eventTimes = () => timeline().times
  const events = () => timeline().events
  const eventRows = () => timeline().rows

  return {
    clip,
    keyframeTimes,
    channelLanes,
    boneOptions,
    poseDetails,
    eventTimes,
    events,
    eventRows
  }
}
export type ActiveClip = ReturnType<typeof createActiveClip>
