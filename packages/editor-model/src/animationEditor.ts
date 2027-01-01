import {
  type AnimationKeyframeValue,
  type AnimationSimpleValue,
  type AnimationClip,
  isKeyframeMap,
  isSimpleAnimationValue,
  type TransformChannelName,
  TRANSFORM_CHANNELS
} from './animationDocument'
import {
  type BonePose,
  ensureVectorChannel,
  materializeNeutralChannelStart,
  keyframeStamp,
  editClip,
  extendLength
} from './animationClip'
import {
  type AnimationKeyframeSide,
  type AnimationKeyframeFormat,
  channelDetailAt,
  keyframeValueAt
} from './keyframeDetails'
import { isMolangExpressionObject, preserveMolangVersions } from '@salplabs/molang/json'
import { cloneJson } from '@salplabs/json-source'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { type BezierHandles } from './animationBezier'

function round3(values: [number, number, number]): [number, number, number] {
  return values.map(value => Math.round(value * 1000) / 1000) as [number, number, number]
}

type AnimationPoseKeyframeWriteResult = {
  clip: AnimationClip
  changed: boolean
  blockedReason: string | null
}

/**
 * Insert or replace vector keyframes at `time` for the given poses while
 * retaining blocked-channel diagnostics for editor callers.
 */
export function setPoseKeyframesWithResult(
  clip: AnimationClip,
  time: number,
  poses: Record<string, BonePose>,
  options?: {
    channels?: readonly (keyof BonePose)[]
    materializeStart?: boolean
  }
): AnimationPoseKeyframeWriteResult {
  const channels = options?.channels ?? (['position', 'rotation', 'scale'] as const)
  const next = editClip(clip, Object.keys(poses), channels)
  const blockedReasons: string[] = []
  let changed = false
  let touchedAnyChannel = false
  const writeOptions = { materializeStart: options?.materializeStart === true }
  for (const [boneName, pose] of Object.entries(poses)) {
    for (const channel of channels) {
      const result = mutateBoneKeyframeTransformChannel(
        next,
        boneName,
        time,
        channel,
        round3(pose[channel]),
        writeOptions
      )
      if (result.changed) changed = true
      if (result.mutated) touchedAnyChannel = true
      if (result.blockedReason) {
        blockedReasons.push(`${boneName} ${channel}: ${result.blockedReason}`)
      }
    }
  }
  if (touchedAnyChannel) {
    const prevLength = next.animation_length
    extendLength(clip, next, time)
    if (next.animation_length !== prevLength) changed = true
  }
  return {
    clip: next,
    changed,
    blockedReason: blockedReasons.length > 0 ? blockedReasons.join(' ') : null
  }
}

type AnimationKeyframeFormatResult = {
  clip: AnimationClip
  changed: boolean
  destructive: boolean
  blockedReason: string | null
}

type AnimationTransformChannelWriteResult = {
  clip: AnimationClip
  changed: boolean
  blockedReason: string | null
}

type AnimationChannelWriteOptions = {
  /** Add the neutral Bedrock start key when writing at a delayed timestamp. */
  materializeStart?: boolean
  /** Prevent writes when the owning bone is locked. */
  locked?: boolean
}

function mutateBoneKeyframeChannelRaw(
  next: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: AnimationKeyframeValue,
  options?: AnimationChannelWriteOptions & { replace?: boolean }
): string | undefined {
  if (next.rawBones !== undefined || Object.hasOwn(next.rawBoneValues ?? {}, bone)) return undefined
  const channel = next.bones[bone] ?? (next.bones[bone] = {})
  if (Object.hasOwn(channel.extras ?? {}, channelKey)) return undefined
  if (options?.materializeStart) materializeNeutralChannelStart(channel, channelKey, time)
  const map = ensureVectorChannel(channel, channelKey, time)
  const authored = keyframeStamp(map, time)
  // Paste replaces the whole key, including its handles, at a canonical stamp.
  const stamp = options?.replace ? String(Number(authored)) : authored
  if (options?.replace) {
    delete channel.editorBezier?.[channelKey]?.[authored]
    delete channel.editorBezier?.[channelKey]?.[stamp]
    if (stamp !== authored) delete map[authored]
  }
  map[stamp] = value
  return stamp
}

/** Write a raw Molang string or object key at `time` for one channel. */
export function setBoneKeyframeChannelRaw(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: AnimationKeyframeValue,
  options?: AnimationChannelWriteOptions
): AnimationClip {
  const next = editClip(clip, [bone], [channelKey])
  if (!mutateBoneKeyframeChannelRaw(next, bone, time, channelKey, value, options)) return next
  extendLength(clip, next, time)
  return next
}

function writeChannelKey(
  next: AnimationClip,
  bone: string,
  time: number,
  channelKey: TransformChannelName,
  value: AnimationKeyframeValue,
  options?: AnimationChannelWriteOptions,
  side?: AnimationKeyframeSide
): { mutated: boolean; changed: boolean } {
  if (
    next.rawBones !== undefined ||
    Object.hasOwn(next.rawBoneValues ?? {}, bone) ||
    Object.hasOwn(next.bones[bone]?.extras ?? {}, channelKey)
  )
    return { mutated: false, changed: false }

  const channel = next.bones[bone] ?? (next.bones[bone] = {})
  const wasMap = isKeyframeMap(channel[channelKey])
  const map = ensureVectorChannel(channel, channelKey, time)
  const stamp = keyframeStamp(map, time)
  const existing = map[stamp]
  const isObject =
    existing !== null &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    !isMolangExpressionObject(existing)
  // Only an authored timestamp map can hold an object key. A simple edit
  // must leave that key and its interpolation metadata intact.
  if (!side && isObject) return { mutated: false, changed: false }

  const hadBones = next.bonesPresent
  delete next.rawBones
  next.bonesPresent = true
  if (next.rawBoneValues && !Object.keys(next.rawBoneValues).length) delete next.rawBoneValues
  const addedStart =
    options?.materializeStart && materializeNeutralChannelStart(channel, channelKey, time)
  const target = addedStart ? ensureVectorChannel(channel, channelKey, time) : map
  let written: AnimationKeyframeValue
  if (side) {
    const object: Record<string, unknown> = isObject
      ? { ...existing }
      : existing === undefined
        ? {}
        : { pre: existing, post: existing }
    if (value == null) delete object[side]
    else object[side] = preserveMolangVersions(object[side], value)
    written = object
  } else written = preserveMolangVersions(existing, value) as AnimationKeyframeValue
  target[stamp] = written
  return {
    mutated: true,
    changed: !wasMap || !hadBones || !!addedStart || !jsonEquals(existing, written)
  }
}

/** Write a simple vector or Molang key without promoting it to a pre/post object. */
export function setBoneKeyframeChannelValue(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: AnimationSimpleValue,
  options?: AnimationChannelWriteOptions
): AnimationClip {
  const next = editClip(clip, [bone], [channelKey])
  const { mutated, changed } = writeChannelKey(next, bone, time, channelKey, value, options)
  if (!mutated) return clip
  extendLength(clip, next, time)
  return changed || clip.animation_length !== next.animation_length ? next : clip
}

/** Convert an authored channel key between Simple and Pre/Post formats. */
export function convertBoneKeyframeChannelFormat(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  format: AnimationKeyframeFormat
): AnimationKeyframeFormatResult {
  const next = editClip(clip, [bone], [channelKey])
  const channel = next.bones[bone]
  const mod = channel?.[channelKey]
  const current = keyframeValueAt(mod, time)
  if (current === undefined)
    return { clip: next, changed: false, destructive: false, blockedReason: null }
  if (Object.hasOwn(channel?.extras ?? {}, channelKey)) {
    return {
      clip: next,
      changed: false,
      destructive: false,
      blockedReason: 'This channel contains unsupported data and cannot be converted.'
    }
  }

  const isObject =
    !!current &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    !isMolangExpressionObject(current)
  if (format === 'prepost') {
    if (isObject) {
      const object = current as Record<string, unknown>
      if (Object.hasOwn(object, 'pre') || Object.hasOwn(object, 'post')) {
        return { clip: next, changed: false, destructive: false, blockedReason: null }
      }
      return {
        clip: next,
        changed: false,
        destructive: false,
        blockedReason: 'This key contains unsupported object data and cannot be converted.'
      }
    }
    if (!isSimpleAnimationValue(current)) {
      return {
        clip: next,
        changed: false,
        destructive: false,
        blockedReason: 'This value is not a supported vector or Molang key.'
      }
    }
    const map = ensureVectorChannel(channel!, channelKey, time)
    const stamp = keyframeStamp(map, time)
    const handles = channel?.editorBezier?.[channelKey]
    if (handles) {
      // The baker needs both ends of a Bézier segment to stay numeric.
      const keys = Object.keys(map)
        .filter(key => Number.isFinite(Number(key)))
        .sort((a, b) => Number(a) - Number(b))
      const index = keys.indexOf(stamp)
      if (keys.slice(Math.max(0, index - 1), index + 2).some(key => handles[key]))
        return {
          clip: next,
          changed: false,
          destructive: false,
          blockedReason:
            'Switch the Bézier keys on this segment to Linear before converting to Pre/Post.'
        }
    }
    map[stamp] = { post: current }
    return { clip: next, changed: true, destructive: false, blockedReason: null }
  }

  if (!isObject) return { clip: next, changed: false, destructive: false, blockedReason: null }
  const object = current as Record<string, unknown>
  const effective = Object.hasOwn(object, 'post') ? object.post : object.pre
  if (!isSimpleAnimationValue(effective)) {
    return {
      clip: next,
      changed: false,
      destructive: false,
      blockedReason:
        'The effective pre/post value is unsupported and cannot be converted to Simple.'
    }
  }
  const map = ensureVectorChannel(channel!, channelKey, time)
  map[keyframeStamp(map, time)] = effective
  return { clip: next, changed: true, destructive: true, blockedReason: null }
}

/**
 * Write one pre/post side while retaining the rest of a timestamp object.
 * Plain values are copied to both sides before the requested side is changed,
 * so promoting a vector or Molang key does not alter its existing fallback.
 */
export function setBoneKeyframeChannelSide(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  side: AnimationKeyframeSide,
  value: AnimationKeyframeValue | null,
  options?: AnimationChannelWriteOptions
): AnimationClip {
  const next = editClip(clip, [bone], [channelKey])
  const { mutated } = writeChannelKey(next, bone, time, channelKey, value, options, side)
  if (!mutated) return next
  extendLength(clip, next, time)
  return next
}

function mutateBoneKeyframeTransformChannel(
  draft: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: [number, number, number],
  options?: AnimationChannelWriteOptions
): {
  mutated: boolean
  changed: boolean
  blockedReason: string | null
} {
  if (
    options?.locked ||
    draft.rawBones !== undefined ||
    Object.hasOwn(draft.rawBoneValues ?? {}, bone) ||
    Object.hasOwn(draft.bones[bone]?.extras ?? {}, channelKey)
  ) {
    return {
      mutated: false,
      changed: false,
      blockedReason: options?.locked
        ? 'This bone is locked and cannot be edited.'
        : 'This channel contains unsupported data and cannot be edited from the model preview.'
    }
  }
  const detail = channelDetailAt(draft.bones[bone]?.[channelKey], time)
  const objectValue = detail.object?.raw
  const hasPrePostValue =
    !!objectValue && (Object.hasOwn(objectValue, 'pre') || Object.hasOwn(objectValue, 'post'))
  const effectiveObjectValue =
    objectValue && Object.hasOwn(objectValue, 'post') ? objectValue.post : objectValue?.pre
  if (
    detail.kind === 'opaque' ||
    (detail.kind === 'object' &&
      (!hasPrePostValue || !isSimpleAnimationValue(effectiveObjectValue)))
  ) {
    return {
      mutated: false,
      changed: false,
      blockedReason:
        'This channel contains unsupported data and cannot be edited from the model preview.'
    }
  }
  const { mutated, changed } = writeChannelKey(
    draft,
    bone,
    time,
    channelKey,
    value,
    options,
    detail.kind === 'object' ? 'post' : undefined
  )
  return {
    mutated,
    changed,
    blockedReason: null
  }
}

/**
 * Write a numeric transform captured from the model preview while preserving
 * the authored representation of the channel at this timestamp.
 */
export function setBoneKeyframeTransformChannel(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: [number, number, number],
  options?: AnimationChannelWriteOptions
): AnimationTransformChannelWriteResult {
  const next = editClip(clip, [bone], [channelKey])
  const result = mutateBoneKeyframeTransformChannel(next, bone, time, channelKey, value, options)
  if (!result.mutated) {
    return {
      clip,
      changed: false,
      blockedReason: result.blockedReason
    }
  }
  const prevLength = next.animation_length
  extendLength(clip, next, time)
  const changed = result.changed || next.animation_length !== prevLength
  return {
    clip: next,
    changed,
    blockedReason: null
  }
}

/** Raw keyframe values copied from bones at one timestamp, keyed by bone. */
export type KeyframeClipboard = Record<
  string,
  Partial<Record<TransformChannelName, AnimationKeyframeValue>> & {
    editorBezier?: Partial<Record<TransformChannelName, BezierHandles>>
  }
>

/**
 * Copy the keyframes authored at `time` for `bones`. Values are copied raw,
 * so Molang strings and pre/post/lerp objects survive a paste unchanged.
 */
export function copyKeyframes(
  clip: AnimationClip,
  bones: readonly string[],
  time: number
): KeyframeClipboard | null {
  const result: KeyframeClipboard = {}
  for (const bone of bones) {
    const channel = clip.bones[bone]
    if (!channel) continue
    for (const key of TRANSFORM_CHANNELS) {
      const mod = channel[key]
      if (!isKeyframeMap(mod)) continue
      const stamp = keyframeStamp(mod, time)
      if (!Object.hasOwn(mod, stamp)) continue
      ;(result[bone] ??= {})[key] = JSON.parse(JSON.stringify(mod[stamp])) as AnimationKeyframeValue
      const handles = channel.editorBezier?.[key]?.[stamp]
      if (handles)
        (result[bone]!.editorBezier ??= {})[key] = JSON.parse(
          JSON.stringify(handles)
        ) as BezierHandles
    }
  }
  return Object.keys(result).length > 0 ? result : null
}

/**
 * Paste copied keyframes at `time`, replacing keys already at that stamp.
 * A single copied bone may be retargeted onto another bone with `target`.
 * Bones in `lockedBones` are skipped.
 */
export function pasteKeyframes(
  clip: AnimationClip,
  copied: KeyframeClipboard,
  time: number,
  options: { target?: string | null; lockedBones?: readonly string[] } = {}
): AnimationClip {
  const entries = Object.entries(copied)
  const retarget = entries.length === 1 && options.target ? options.target : null
  const locked = new Set(options.lockedBones ?? [])
  let next: AnimationClip | null = null
  let mutatedAny = false
  for (const [sourceBone, channels] of entries) {
    const bone = retarget ?? sourceBone
    if (locked.has(bone)) continue
    for (const key of TRANSFORM_CHANNELS) {
      const value = channels[key]
      if (value === undefined) continue
      next ??= editClip(clip, retarget ? [retarget] : Object.keys(copied))
      const stamp = mutateBoneKeyframeChannelRaw(next, bone, time, key, cloneJson(value), {
        materializeStart: true,
        replace: true
      })
      if (stamp === undefined) continue
      mutatedAny = true
      const owner = next.bones[bone]
      if (!owner) continue
      const handles = channels.editorBezier?.[key]
      if (handles) {
        const curves = ((owner.editorBezier ??= {})[key] ??= {})
        curves[stamp] = cloneJson(handles)
      }
    }
  }
  if (!next) return clip
  if (mutatedAny) {
    extendLength(clip, next, time)
  }
  return next
}
