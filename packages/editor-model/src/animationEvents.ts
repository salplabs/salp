import { type AnimationClip } from './animationDocument'
import {
  keyframeTimesFromClip,
  hasMoveDestination,
  roundedAnimationTime,
  keyframeStamp,
  timesEqual,
  editClip,
  eventTrack,
  type AnimationEventValue,
  extendLength
} from './animationClip'
import type { AnimationEventTrackName } from '@salplabs/model-viewer/core'

/** Insert or replace one sound, particle, or timeline event without rewriting other fields. */
export function setAnimationEvent(
  clip: AnimationClip,
  name: AnimationEventTrackName,
  time: number,
  value: AnimationEventValue
): AnimationClip {
  const next = editClip(clip, [], [], [name])
  const extras = next.extras ?? (next.extras = {})
  const track = eventTrack(next, name) ?? (extras[name] = {})
  track[keyframeStamp(track, time)] = value
  extendLength(clip, next, time)
  return next
}

/** Remove one event stamp and leave the track absent when it becomes empty. */
export function removeAnimationEvent(
  clip: AnimationClip,
  name: AnimationEventTrackName,
  time: number
): AnimationClip {
  const next = editClip(clip, [], [], [name])
  const eventMap = eventTrack(next, name)
  if (!eventMap) return next
  delete eventMap[keyframeStamp(eventMap, time)]
  if (Object.keys(eventMap).length === 0) delete next.extras![name]
  return next
}

type AnimationEventMoveResult = {
  clip: AnimationClip
  changed: boolean
  conflict: boolean
}

/** Move one event without overwriting another value in the same Bedrock track. */
export function moveAnimationEvent(
  clip: AnimationClip,
  name: AnimationEventTrackName,
  fromTime: number,
  toTime: number
): AnimationEventMoveResult {
  const next = editClip(clip, [], [], [name])
  if (timesEqual(fromTime, toTime)) return { clip: next, changed: false, conflict: false }
  const eventMap = eventTrack(next, name)
  if (!eventMap) return { clip: next, changed: false, conflict: false }
  const sourceStamp = keyframeStamp(eventMap, fromTime)
  if (!Object.hasOwn(eventMap, sourceStamp)) return { clip: next, changed: false, conflict: false }
  const destination = roundedAnimationTime(toTime)
  if (
    hasMoveDestination(
      Object.keys(eventMap).filter(key => key !== sourceStamp),
      toTime,
      destination
    )
  )
    return { clip: next, changed: false, conflict: true }
  if (Number(sourceStamp) === destination) return { clip: next, changed: false, conflict: false }
  const value = eventMap[sourceStamp]
  if (value === undefined) return { clip: next, changed: false, conflict: false }
  delete eventMap[sourceStamp]
  eventMap[String(destination)] = value
  const maxTime = Math.max(destination, next.animation_length ?? 0, ...keyframeTimesFromClip(next))
  if (maxTime > 0) next.animation_length = maxTime
  return { clip: next, changed: true, conflict: false }
}
