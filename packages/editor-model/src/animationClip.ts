import {
  type AnimationKeyframeValue,
  type AnimationBoneChannel,
  type AnimationClip,
  isVec3,
  isKeyframeMap,
  isSimpleAnimationValue,
  TRANSFORM_CHANNELS
} from './animationDocument'
import {
  ANIMATION_EVENT_TRACK_NAMES,
  type AnimationEventTrackName
} from '@salplabs/model-viewer/core'

export type AnimationEventValue =
  | string
  | number
  | boolean
  | null
  | unknown[]
  | Record<string, unknown>
type AnimationEventTrack = Record<string, AnimationEventValue>

export function eventTrack(clip: AnimationClip, name: AnimationEventTrackName) {
  const value = clip.extras?.[name]
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as AnimationEventTrack)
    : undefined
}

export type BonePose = {
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
}

export function ensureVectorChannel(
  channel: AnimationBoneChannel,
  key: 'position' | 'rotation' | 'scale',
  time: number
): Record<string, AnimationKeyframeValue> {
  const existing = channel[key]
  if (isKeyframeMap(existing)) return existing
  // Promote constant channel to a map at stamp 0 so we can add keys.
  const created: Record<string, AnimationKeyframeValue> = {}
  if (isSimpleAnimationValue(existing)) {
    created[timesEqual(time, 0) ? '0' : '0.0'] = isVec3(existing)
      ? [existing[0], existing[1], existing[2]]
      : existing
  }
  channel[key] = created
  return created
}

function neutralChannelValue(key: 'position' | 'rotation' | 'scale'): [number, number, number] {
  return key === 'scale' ? [1, 1, 1] : [0, 0, 0]
}

/**
 * Materialize the neutral Bedrock start of a channel before writing a delayed
 * editor key. Bedrock samples the first authored key before its timestamp, so
 * a neutral key at zero is required for a delayed transition from rest.
 */
export function materializeNeutralChannelStart(
  channel: AnimationBoneChannel,
  key: 'position' | 'rotation' | 'scale',
  time: number
): boolean {
  if (time <= 1e-6) return false
  const map = ensureVectorChannel(channel, key, time)
  if (Object.keys(map).some(stamp => timesEqual(Number(stamp), 0))) return false
  channel[key] = {
    '0.0': neutralChannelValue(key),
    ...map
  }
  return true
}

/** Collect sorted keyframe timestamps from all bone channels in a clip. */
export function keyframeTimesFromClip(clip: AnimationClip): number[] {
  const times = new Set<number>()
  for (const channel of Object.values(clip.bones)) {
    for (const key of ['position', 'rotation', 'scale'] as const) {
      const mod = channel[key]
      if (mod !== undefined && !isKeyframeMap(mod)) {
        times.add(0)
        continue
      }
      if (!isKeyframeMap(mod)) continue
      for (const stamp of Object.keys(mod)) {
        const value = Number(stamp)
        if (Number.isFinite(value)) times.add(value)
      }
    }
  }
  // Bedrock derives animation duration from event/timeline stamps too. Keep
  // these timestamps visible to scrubbing and duration inference even when a
  // clip has no bone transforms.
  for (const trackName of ANIMATION_EVENT_TRACK_NAMES) {
    const track = eventTrack(clip, trackName)
    if (!track) continue
    for (const stamp of Object.keys(track)) {
      const value = Number(stamp)
      if (Number.isFinite(value)) times.add(value)
    }
  }
  return [...times].sort((a, b) => a - b)
}

export function inferredAnimationLength(clip: AnimationClip): number {
  const keyMax = bounded.has(clip) ? 0 : (keyframeTimesFromClip(clip).at(-1) ?? 0)
  const declared = clip.animation_length ?? 0
  return Math.max(declared, keyMax, 0)
}

export function hasMoveDestination(keys: string[], requested: number, stored: number): boolean {
  return keys.some(key => timesEqual(Number(key), requested) || timesEqual(Number(key), stored))
}

export function roundedAnimationTime(time: number): number {
  return Math.round(time * 100) / 100
}

// Keep the authored spelling used by Bézier handles. New channels must
// address the selected time, even when it falls between timeline steps.
export function keyframeStamp(map: Record<string, unknown>, time: number): string {
  const stamp = String(time)
  if (Object.hasOwn(map, stamp)) return stamp
  let approximate: string | undefined
  for (const key of Object.keys(map)) {
    const authored = Number(key)
    if (authored === time) return key
    if (timesEqual(authored, time)) approximate ??= key
  }
  return approximate ?? stamp
}

export function timesEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6
}

/** Copy the maps a command writes. Keys themselves are immutable values. */
export function editClip(
  clip: AnimationClip,
  bones: readonly string[],
  channels: readonly (keyof BonePose)[] = TRANSFORM_CHANNELS,
  events: readonly AnimationEventTrackName[] = []
): AnimationClip {
  const next = { ...clip, bones: !bones.length && events.length ? clip.bones : { ...clip.bones } }
  if (clip.rawBoneValues) next.rawBoneValues = { ...clip.rawBoneValues }
  for (const name of bones) {
    const original = clip.bones[name]
    if (!original) continue
    const target = (next.bones[name] = { ...original })
    if (original.editorBezier) target.editorBezier = { ...original.editorBezier }
    for (const key of channels) {
      const map = original[key]
      if (isKeyframeMap(map)) target[key] = { ...map }
      const handles = original.editorBezier?.[key]
      if (handles) target.editorBezier![key] = { ...handles }
    }
  }
  if (events.length && clip.extras) {
    const extras = (next.extras = { ...clip.extras })
    for (const name of events) {
      const track = eventTrack(clip, name)
      if (track) extras[name] = { ...track }
    }
  }
  return next
}

// Once an insertion has established the upper bound, another insertion
// cannot shorten it. Deletions and retiming deliberately start a new bound.
const bounded = new WeakSet<AnimationClip>()
export function extendLength(clip: AnimationClip, next: AnimationClip, time: number) {
  const length = Math.max(
    time,
    next.animation_length ?? 0,
    bounded.has(clip) ? 0 : (keyframeTimesFromClip(next).at(-1) ?? 0)
  )
  bounded.add(next)
  if (length > 0) next.animation_length = length
}
