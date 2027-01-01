import {
  type AnimationKeyframeValue,
  type AnimationClip,
  type AnimationDocument,
  isVec3,
  isKeyframeMap,
  isSimpleAnimationValue
} from './animationDocument'
import {
  ensureVectorChannel,
  keyframeTimesFromClip,
  hasMoveDestination,
  roundedAnimationTime,
  keyframeStamp,
  timesEqual,
  editClip,
  eventTrack,
  type AnimationEventValue
} from './animationClip'
import { keyframeValueAt } from './keyframeDetails'
import { ANIMATION_EVENT_TRACK_NAMES } from '@salplabs/model-viewer/core'

/** Rename a bone in every loaded animation channel without changing opaque data. */
export function renameBoneInAnimationDocument(
  document: AnimationDocument,
  from: string,
  to: string
): AnimationDocument {
  if (!from || !to || from === to || animationBoneRenameCollides(document, from, to))
    return document
  const next = { ...document, animations: { ...document.animations } }
  for (const [id, original] of Object.entries(document.animations)) {
    if (!Object.hasOwn(original.bones, from) && !Object.hasOwn(original.rawBoneValues ?? {}, from))
      continue
    const clip = (next.animations[id] = editClip(original, []))
    if (Object.hasOwn(clip.bones, from)) {
      const renamed = clip.bones[from]
      delete clip.bones[from]
      clip.bones[to] = renamed!
    }
    if (clip.rawBoneValues && Object.hasOwn(clip.rawBoneValues, from)) {
      clip.rawBoneValues[to] = clip.rawBoneValues[from]
      delete clip.rawBoneValues[from]
    }
  }
  return next
}

/** A geometry rename must not overwrite an orphaned channel already using `to`. */
export function animationBoneRenameCollides(
  document: AnimationDocument,
  from: string,
  to: string
): boolean {
  if (!from || !to || from === to) return false
  return Object.values(document.animations).some(
    clip => Object.hasOwn(clip.bones, from) && Object.hasOwn(clip.bones, to)
  )
}

/** Remove vector/Molang/object keys at `time` for the given bones (or all). */
export function removeKeyframeAt(
  clip: AnimationClip,
  time: number,
  bones?: string[] | null
): AnimationClip {
  const next = editClip(
    clip,
    bones ?? Object.keys(clip.bones),
    undefined,
    bones ? [] : ANIMATION_EVENT_TRACK_NAMES
  )
  const filter = bones == null ? null : new Set(bones)
  for (const [boneName, channel] of Object.entries(next.bones)) {
    if (filter && !filter.has(boneName)) continue
    for (const key of ['position', 'rotation', 'scale'] as const) {
      const mod = channel[key]
      if (!isKeyframeMap(mod)) continue
      const stamp = keyframeStamp(mod, time)
      if (!Object.hasOwn(mod, stamp)) continue
      delete mod[stamp]
      delete channel.editorBezier?.[key]?.[stamp]
      if (Object.keys(mod).length === 0) delete channel[key]
    }
  }
  if (filter === null)
    for (const trackName of ANIMATION_EVENT_TRACK_NAMES) {
      const eventMap = eventTrack(next, trackName)
      if (!eventMap) continue
      for (const stamp of Object.keys(eventMap)) {
        if (timesEqual(Number(stamp), time)) delete eventMap[stamp]
      }
      if (Object.keys(eventMap).length === 0) delete next.extras![trackName]
    }
  return next
}

function removeBoneChannelKey(
  clip: AnimationClip,
  boneName: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale'
): boolean {
  const channel = clip.bones[boneName]
  if (!channel || Object.hasOwn(channel.extras ?? {}, channelKey)) return false
  const mod = channel[channelKey]
  if (mod === undefined) return false

  if (!isKeyframeMap(mod)) {
    if (!timesEqual(time, 0)) return false
    if (!isRemovableAnimationKeyValue(mod)) return false
    delete channel[channelKey]
  } else {
    const stamp = keyframeStamp(mod, time)
    if (!isRemovableAnimationKeyValue(mod[stamp])) return false
    delete mod[stamp]
    delete channel.editorBezier?.[channelKey]?.[stamp]
    if (Object.keys(mod).length === 0) delete channel[channelKey]
  }

  if (
    channel.position === undefined &&
    channel.rotation === undefined &&
    channel.scale === undefined &&
    (!channel.extras || Object.keys(channel.extras).length === 0)
  ) {
    delete clip.bones[boneName]
  }
  return true
}

function isRemovableAnimationKeyValue(value: unknown): boolean {
  if (isSimpleAnimationValue(value)) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const object = value as Record<string, unknown>
  return isSimpleAnimationValue(object.pre) || isSimpleAnimationValue(object.post)
}

/** Remove one bone's transform channel value at one timestamp. */
export function removeBoneKeyframeChannelAt(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale'
): AnimationClip {
  const next = editClip(clip, [bone], [channelKey])
  if (next.rawBones !== undefined || Object.hasOwn(next.rawBoneValues ?? {}, bone)) return clip
  return removeBoneChannelKey(next, bone, time, channelKey) ? next : clip
}

/** Remove one channel/time marker for the supplied bones, skipping excluded bones. */
export function removeAnimationChannelClusterAt(
  clip: AnimationClip,
  channelKey: 'position' | 'rotation' | 'scale',
  time: number,
  bones: string[],
  options?: { excludeBones?: string[] }
): AnimationClip {
  const next = editClip(clip, bones, [channelKey])
  if (next.rawBones !== undefined) return clip
  const selected = new Set(bones)
  const excluded = new Set(options?.excludeBones ?? [])
  let changed = false
  for (const bone of selected) {
    if (excluded.has(bone) || Object.hasOwn(next.rawBoneValues ?? {}, bone)) continue
    if (removeBoneChannelKey(next, bone, time, channelKey)) changed = true
  }
  return changed ? next : clip
}

/** Remove all authored animation data for one bone, without touching geometry. */
export function removeAnimationBoneData(clip: AnimationClip, boneName: string): AnimationClip {
  const next = editClip(clip, [], [])
  // Opaque bone containers are deliberately left untouched. Removing one
  // entry would require rewriting data this editor cannot understand safely.
  if (next.rawBones !== undefined || Object.hasOwn(next.rawBoneValues ?? {}, boneName)) return clip
  if (!Object.hasOwn(next.bones, boneName)) return clip
  delete next.bones[boneName]
  return next
}

/** Move keys from `fromTime` to `toTime` for the given bones (or all). */
export function moveKeyframe(
  clip: AnimationClip,
  fromTime: number,
  toTime: number,
  bones?: string[] | null,
  options?: { excludeBones?: string[] }
): AnimationClip {
  const next = editClip(
    clip,
    bones ?? Object.keys(clip.bones),
    undefined,
    bones ? [] : ANIMATION_EVENT_TRACK_NAMES
  )
  const destination = roundedAnimationTime(toTime)
  if (!Number.isFinite(destination) || timesEqual(fromTime, toTime)) return clip
  const filter = bones == null ? null : new Set(bones)
  const excluded = new Set(options?.excludeBones ?? [])
  const toStamp = String(destination)
  const collides = (map: Record<string, unknown>) => {
    const keys = Object.keys(map)
    return (
      keys.some(key => timesEqual(Number(key), fromTime)) &&
      hasMoveDestination(keys, toTime, destination)
    )
  }

  // A timeline drag must never silently destroy an existing destination key.
  // Returning the original clip lets the UI surface a conflict and preserve
  // both authored values for an explicit follow-up action.
  for (const boneName of filter ?? Object.keys(next.bones)) {
    const channel = next.bones[boneName]
    if (!channel || excluded.has(boneName)) continue
    for (const key of ['position', 'rotation', 'scale'] as const) {
      // A constant has one visible key at zero. Promote it on the cloned
      // channel so it follows the same collision and move rules as a map.
      if (fromTime === 0 && isSimpleAnimationValue(channel[key]))
        ensureVectorChannel(channel, key, fromTime)
      const mod = channel[key]
      if (!isKeyframeMap(mod)) continue
      if (collides(mod)) {
        return clip
      }
    }
  }

  if (filter === null)
    for (const trackName of ANIMATION_EVENT_TRACK_NAMES) {
      const eventMap = eventTrack(next, trackName)
      if (!eventMap) continue
      if (collides(eventMap)) {
        return clip
      }
    }

  let moved = false
  for (const boneName of filter ?? Object.keys(next.bones)) {
    const channel = next.bones[boneName]
    if (!channel || excluded.has(boneName)) continue
    for (const key of ['position', 'rotation', 'scale'] as const) {
      const mod = channel[key]
      if (!isKeyframeMap(mod)) continue
      let value: AnimationKeyframeValue | undefined
      for (const stamp of Object.keys(mod)) {
        if (timesEqual(Number(stamp), fromTime)) {
          value = mod[stamp]
          delete mod[stamp]
          break
        }
      }
      if (value !== undefined) {
        moved = true
        mod[toStamp] = value
        const handles = channel.editorBezier?.[key]
        const handleStamp =
          handles && Object.keys(handles).find(stamp => timesEqual(Number(stamp), fromTime))
        if (handles && handleStamp !== undefined) {
          handles[toStamp] = handles[handleStamp]!
          delete handles[handleStamp]
        }
      }
    }
  }
  if (filter === null) {
    for (const trackName of ANIMATION_EVENT_TRACK_NAMES) {
      const eventMap = eventTrack(next, trackName)
      if (!eventMap) continue
      let value: AnimationEventValue | undefined
      for (const stamp of Object.keys(eventMap)) {
        if (timesEqual(Number(stamp), fromTime)) {
          value = eventMap[stamp]
          delete eventMap[stamp]
          break
        }
      }
      if (value !== undefined) {
        moved = true
        eventMap[toStamp] = value
      }
    }
  }
  if (!moved) return clip
  const maxTime = Math.max(destination, ...keyframeTimesFromClip(next), next.animation_length ?? 0)
  if (maxTime > 0) next.animation_length = maxTime
  return next
}

type BoneKeyframeVectors = {
  position: [number, number, number] | null
  rotation: [number, number, number] | null
  scale: [number, number, number] | null
}

export function getBoneKeyframeValues(
  clip: AnimationClip,
  bone: string,
  time: number
): BoneKeyframeVectors {
  const channel = clip.bones[bone]
  const result: BoneKeyframeVectors = {
    position: null,
    rotation: null,
    scale: null
  }
  if (!channel) return result
  for (const key of ['position', 'rotation', 'scale'] as const) {
    const mod = channel[key]
    if (mod === undefined) continue
    if (!isKeyframeMap(mod)) {
      if (isVec3(mod) && timesEqual(time, 0)) {
        result[key] = [mod[0], mod[1], mod[2]]
      } else if (typeof mod === 'number' && timesEqual(time, 0)) {
        result[key] = [mod, mod, mod]
      }
      continue
    }
    const value = keyframeValueAt(mod, time)
    if (value !== undefined) {
      if (isVec3(value)) {
        result[key] = [value[0], value[1], value[2]]
      } else if (typeof value === 'number') {
        result[key] = [value, value, value]
      }
    }
  }
  return result
}

/** Bones that have any channel key exactly at `time`. */
export function bonesKeyedAt(clip: AnimationClip, time: number): string[] {
  const names: string[] = []
  for (const [boneName, channel] of Object.entries(clip.bones)) {
    let hit = false
    for (const key of ['position', 'rotation', 'scale'] as const) {
      const mod = channel[key]
      if (mod !== undefined && !isKeyframeMap(mod)) {
        if (Math.abs(time) < 1e-6) hit = true
        if (hit) break
        continue
      }
      if (!isKeyframeMap(mod)) continue
      for (const stamp of Object.keys(mod)) {
        if (Math.abs(Number(stamp) - time) < 1e-6) {
          hit = true
          break
        }
      }
      if (hit) break
    }
    if (hit) names.push(boneName)
  }
  return names
}

export function neighboringKeyframeTimes(
  times: number[],
  time: number
): { previous: number | null; next: number | null } {
  let previous: number | null = null
  let next: number | null = null
  for (const t of times) {
    if (t < time - 1e-6) previous = t
    else if (t > time + 1e-6) {
      next = t
      break
    }
  }
  return { previous, next }
}

/** Delta of vector channels at `time` vs previous key (or rest zeros/ones). */
export function getBoneKeyframeDelta(
  clip: AnimationClip,
  bone: string,
  time: number
): {
  position: [number, number, number] | null
  rotation: [number, number, number] | null
  scale: [number, number, number] | null
  previousTime: number | null
} {
  const times = keyframeTimesFromClip(clip)
  const { previous } = neighboringKeyframeTimes(times, time)
  const current = getBoneKeyframeValues(clip, bone, time)
  const prior = previous != null ? getBoneKeyframeValues(clip, bone, previous) : null
  const delta = (
    cur: [number, number, number] | null,
    prev: [number, number, number] | null,
    rest: [number, number, number]
  ): [number, number, number] | null => {
    if (!cur) return null
    const base = prev ?? rest
    return [cur[0] - base[0], cur[1] - base[1], cur[2] - base[2]]
  }
  return {
    position: delta(current.position, prior?.position ?? null, [0, 0, 0]),
    rotation: delta(current.rotation, prior?.rotation ?? null, [0, 0, 0]),
    scale: delta(current.scale, prior?.scale ?? null, [1, 1, 1]),
    previousTime: previous
  }
}
