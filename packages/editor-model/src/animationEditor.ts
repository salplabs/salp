import { createAnimationPreviewExecutor, evaluateVec3 } from '@salpland/model-viewer/core'
import {
  isMolangExpressionObject,
  normalizeMolangExpressions,
  preserveMolangVersions,
  type NormalizedMolang,
  type VersionedMolangExpression
} from '@salpland/molang/json'
import { cloneJson } from '@salpland/json-source'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import { bakeBezierChannel, type BezierHandles, type BezierKeyframes } from './animationBezier'

/** Bedrock bone modifiers may be scalar, vector, Molang, or timestamp objects. */
type AnimationComponent = number | string | VersionedMolangExpression
export type AnimationVec3 = [AnimationComponent, AnimationComponent, AnimationComponent]
/**
 * Bedrock accepts a small set of transform values, but preserving malformed or
 * newer values is still important: an editor pass must not erase an authored
 * key just because this UI cannot evaluate it yet.
 */
export type AnimationKeyframeValue =
  | number
  | AnimationVec3
  | string
  | Record<string, unknown>
  | unknown[]
  | boolean
  | null

export type AnimationSimpleValue = number | AnimationVec3 | string | VersionedMolangExpression

/** Timestamp map or a constant (non-map) channel value. */
export type AnimationChannelValue =
  | Record<string, AnimationKeyframeValue>
  | number
  | AnimationVec3
  | string

type AnimationBoneChannel = {
  position?: AnimationChannelValue
  rotation?: AnimationChannelValue
  scale?: AnimationChannelValue
  /** Editor-only handles, persisted separately from the Bedrock animation. */
  editorBezier?: Partial<Record<'position' | 'rotation' | 'scale', BezierKeyframes>>
  /** Bone keys other than position/rotation/scale (relative_to, etc.). */
  extras?: Record<string, unknown>
}

export type AnimationClip = {
  loop?: boolean | 'hold_on_last_frame'
  animation_length?: number
  start_delay?: string | VersionedMolangExpression
  loop_delay?: string | VersionedMolangExpression
  anim_time_update?: string | VersionedMolangExpression
  blend_weight?: string | number | VersionedMolangExpression
  override_previous_animation?: boolean
  bones: Record<string, AnimationBoneChannel>
  extras?: Record<string, unknown>
  /** Raw values retained when a known Bedrock container is malformed or newer than this editor. */
  rawBones?: unknown
  rawBoneValues?: Record<string, unknown>
  /** Preserve the distinction between an omitted optional `bones` object and `{}`. */
  bonesPresent?: boolean
}

export type AnimationDocument = {
  formatVersion: string
  animations: Record<string, AnimationClip>
  extras: Record<string, unknown>
  /** Raw value retained when the root `animations` container is malformed. */
  rawAnimations?: unknown
  /** Raw clip values retained until that identifier is explicitly edited. */
  rawAnimationValues?: Record<string, unknown>
  diagnostics?: string[]
  /** Retain the sidecar after the last Bézier key is converted back to native. */
  editorDataPresent?: boolean
}

type BonePose = {
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
}

export const ANIMATION_EVENT_TRACK_NAMES = [
  'particle_effects',
  'sound_effects',
  'timeline'
] as const
export type AnimationEventTrackName = (typeof ANIMATION_EVENT_TRACK_NAMES)[number]
export type AnimationEventValue =
  | string
  | number
  | boolean
  | null
  | unknown[]
  | Record<string, unknown>
type AnimationEventTrack = Record<string, AnimationEventValue>

const EVENT_TRACK_NAMES = ANIMATION_EVENT_TRACK_NAMES

function withoutKeys(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const result = { ...value }
  for (const key of keys) delete result[key]
  return result
}

function round3(values: [number, number, number]): [number, number, number] {
  return values.map(value => Math.round(value * 1000) / 1000) as [number, number, number]
}

function isVec3(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    typeof value[2] === 'number'
  )
}

/** Numeric and/or Molang components, e.g. `["math.sin(...)", 0, 0]`. */
function isVec3Expr(value: unknown): value is AnimationVec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    [value[0], value[1], value[2]].every(
      component =>
        typeof component === 'number' ||
        typeof component === 'string' ||
        isMolangExpressionObject(component)
    )
  )
}

function parseVec3Expr(value: unknown): AnimationVec3 | undefined {
  if (!isVec3Expr(value)) return undefined
  // JSON numbers outside the finite range round-trip as null. Keep
  // the other axes and prevent a malformed constant from becoming a map.
  if (value.some(v => typeof v === 'number' && !Number.isFinite(v)))
    return value.map(v =>
      typeof v === 'number' && !Number.isFinite(v) ? null : v
    ) as AnimationVec3
  if (isVec3(value)) {
    return [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0]
  }
  return [value[0], value[1], value[2]]
}

/** Preserve vectors as tuples; keep Molang strings and object keyframes opaque. */
function parseKeyframeMap(mod: unknown): Record<string, AnimationKeyframeValue> | undefined {
  if (!mod || typeof mod !== 'object' || Array.isArray(mod)) return undefined
  const entries: Record<string, AnimationKeyframeValue> = {}
  for (const [time, transform] of Object.entries(mod as Record<string, unknown>)) {
    const vec = parseVec3Expr(transform)
    if (vec) {
      entries[time] = vec
    } else if (typeof transform === 'number' && Number.isFinite(transform)) {
      entries[time] = transform
    } else if (typeof transform === 'string') {
      entries[time] = transform
    } else if (transform && typeof transform === 'object' && !Array.isArray(transform)) {
      entries[time] = { ...(transform as Record<string, unknown>) }
    } else {
      // Keep unsupported scalar/array/null values in the timestamp map. The
      // viewer can diagnose/skip them, but serialization must retain them.
      entries[time] = transform as AnimationKeyframeValue
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined
}

export function isKeyframeMap(value: unknown): value is Record<string, AnimationKeyframeValue> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !isMolangExpressionObject(value)
  )
}

function parseChannelValue(mod: unknown): AnimationChannelValue | undefined {
  if (isMolangExpressionObject(mod)) return { ...mod }
  if (typeof mod === 'string') return mod
  if (typeof mod === 'number' && Number.isFinite(mod)) return mod
  const vec = parseVec3Expr(mod)
  if (vec) return vec
  return parseKeyframeMap(mod)
}

function parseBoneChannel(bone: Record<string, unknown>): AnimationBoneChannel {
  const channel: AnimationBoneChannel = {}
  const extras = withoutKeys(bone, ['position', 'rotation', 'scale'])
  for (const key of ['position', 'rotation', 'scale'] as const) {
    const parsed = parseChannelValue(bone[key])
    if (parsed !== undefined) channel[key] = parsed
    else if (Object.prototype.hasOwnProperty.call(bone, key)) extras[key] = bone[key]
  }
  if (Object.keys(extras).length > 0) channel.extras = extras
  return channel
}

export function parseAnimationDocument(
  text: string,
  parseJsonc?: (input: string) => Promise<unknown>
): Promise<AnimationDocument> {
  const parse = parseJsonc ?? (async (input: string) => JSON.parse(input))
  return parse(text).then(value => {
    const root = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
    const hasAnimations = Object.prototype.hasOwnProperty.call(root, 'animations')
    const animationsIsObject =
      !!root.animations && typeof root.animations === 'object' && !Array.isArray(root.animations)
    const animationsRaw = (animationsIsObject ? root.animations : {}) as Record<string, unknown>
    const animations: Record<string, AnimationClip> = {}
    const rawAnimationValues: Record<string, unknown> = {}
    const diagnostics: string[] = []
    if (hasAnimations && !animationsIsObject) {
      diagnostics.push(
        'The animation document `animations` container is not an object; it is preserved and editing it will canonicalize the container.'
      )
    }
    for (const [id, clipValue] of Object.entries(animationsRaw)) {
      if (!clipValue || typeof clipValue !== 'object' || Array.isArray(clipValue)) {
        rawAnimationValues[id] = clipValue
        animations[id] = { bones: {}, extras: {}, bonesPresent: false }
        diagnostics.push(
          `Animation ${id} is not an object; it is preserved until that clip is explicitly edited.`
        )
        continue
      }
      const clip = (clipValue && typeof clipValue === 'object' ? clipValue : {}) as Record<
        string,
        unknown
      >
      const hasBones = Object.prototype.hasOwnProperty.call(clip, 'bones')
      const bonesIsObject =
        !!clip.bones && typeof clip.bones === 'object' && !Array.isArray(clip.bones)
      const bonesRaw = (bonesIsObject ? clip.bones : {}) as Record<string, unknown>
      const bones: Record<string, AnimationBoneChannel> = {}
      const rawBoneValues: Record<string, unknown> = {}
      for (const [boneName, boneValue] of Object.entries(bonesRaw)) {
        const boneIsObject =
          !!boneValue && typeof boneValue === 'object' && !Array.isArray(boneValue)
        if (!boneIsObject) rawBoneValues[boneName] = boneValue
        const bone = (boneIsObject ? boneValue : {}) as Record<string, unknown>
        bones[boneName] = parseBoneChannel(bone)
      }
      const hasLoop = Object.prototype.hasOwnProperty.call(clip, 'loop')
      const parsedLoop =
        clip.loop === 'hold_on_last_frame'
          ? ('hold_on_last_frame' as const)
          : typeof clip.loop === 'boolean'
            ? clip.loop
            : undefined
      const clipExtras = withoutKeys(clip, [
        'loop',
        'animation_length',
        'start_delay',
        'loop_delay',
        'bones',
        'anim_time_update',
        'blend_weight',
        'override_previous_animation'
      ])
      if (hasLoop && parsedLoop === undefined) clipExtras.loop = clip.loop
      const hasOverride = Object.prototype.hasOwnProperty.call(clip, 'override_previous_animation')
      const parsedOverride =
        typeof clip.override_previous_animation === 'boolean'
          ? clip.override_previous_animation
          : undefined
      if (hasOverride && parsedOverride === undefined) {
        clipExtras.override_previous_animation = clip.override_previous_animation
      }
      if (
        Object.prototype.hasOwnProperty.call(clip, 'animation_length') &&
        typeof clip.animation_length !== 'number'
      ) {
        clipExtras.animation_length = clip.animation_length
      }
      if (
        Object.prototype.hasOwnProperty.call(clip, 'anim_time_update') &&
        typeof clip.anim_time_update !== 'string' &&
        !isMolangExpressionObject(clip.anim_time_update)
      ) {
        clipExtras.anim_time_update = clip.anim_time_update
      }
      if (
        Object.prototype.hasOwnProperty.call(clip, 'start_delay') &&
        typeof clip.start_delay !== 'string' &&
        !isMolangExpressionObject(clip.start_delay)
      ) {
        clipExtras.start_delay = clip.start_delay
      }
      if (
        Object.prototype.hasOwnProperty.call(clip, 'loop_delay') &&
        typeof clip.loop_delay !== 'string' &&
        !isMolangExpressionObject(clip.loop_delay)
      ) {
        clipExtras.loop_delay = clip.loop_delay
      }
      if (
        Object.prototype.hasOwnProperty.call(clip, 'blend_weight') &&
        typeof clip.blend_weight !== 'string' &&
        typeof clip.blend_weight !== 'number' &&
        !isMolangExpressionObject(clip.blend_weight)
      ) {
        clipExtras.blend_weight = clip.blend_weight
      }
      const parsedClip: AnimationClip = {
        loop: parsedLoop,
        animation_length:
          typeof clip.animation_length === 'number' ? clip.animation_length : undefined,
        start_delay:
          typeof clip.start_delay === 'string' || isMolangExpressionObject(clip.start_delay)
            ? clip.start_delay
            : undefined,
        loop_delay:
          typeof clip.loop_delay === 'string' || isMolangExpressionObject(clip.loop_delay)
            ? clip.loop_delay
            : undefined,
        anim_time_update:
          typeof clip.anim_time_update === 'string' ||
          isMolangExpressionObject(clip.anim_time_update)
            ? clip.anim_time_update
            : undefined,
        blend_weight:
          typeof clip.blend_weight === 'string' ||
          typeof clip.blend_weight === 'number' ||
          isMolangExpressionObject(clip.blend_weight)
            ? clip.blend_weight
            : undefined,
        override_previous_animation: parsedOverride,
        bones,
        extras: clipExtras,
        bonesPresent: hasBones
      }
      if (hasBones && !bonesIsObject) parsedClip.rawBones = clip.bones
      if (Object.keys(rawBoneValues).length > 0) parsedClip.rawBoneValues = rawBoneValues
      animations[id] = parsedClip
    }
    const extras = withoutKeys(root, ['format_version', 'animations'])
    if (
      Object.prototype.hasOwnProperty.call(root, 'format_version') &&
      typeof root.format_version !== 'string'
    ) {
      extras.format_version = root.format_version
      diagnostics.push(
        'The animation document `format_version` is not a string; it is preserved as authored metadata.'
      )
    }
    return {
      formatVersion: typeof root.format_version === 'string' ? root.format_version : '1.8.0',
      animations,
      extras,
      ...(hasAnimations && !animationsIsObject ? { rawAnimations: root.animations } : {}),
      ...(Object.keys(rawAnimationValues).length > 0 ? { rawAnimationValues } : {}),
      ...(diagnostics.length > 0 ? { diagnostics } : {})
    }
  })
}

function serializeBoneChannel(channel: AnimationBoneChannel): Record<string, unknown> {
  const bone: Record<string, unknown> = { ...(channel.extras ?? {}) }
  for (const key of ['position', 'rotation', 'scale'] as const) {
    if (channel[key] !== undefined) bone[key] = channel[key]
  }
  return bone
}

export function animationDocumentValue(
  document: AnimationDocument,
  options: { bake?: boolean } = {}
) {
  const animations: Record<string, unknown> = {}
  for (const [id, clip] of Object.entries(document.animations)) {
    const rawClip = document.rawAnimationValues?.[id]
    const clipHasAuthoredData =
      clip.loop !== undefined ||
      clip.animation_length !== undefined ||
      clip.start_delay !== undefined ||
      clip.loop_delay !== undefined ||
      clip.anim_time_update !== undefined ||
      clip.blend_weight !== undefined ||
      clip.override_previous_animation !== undefined ||
      Object.keys(clip.bones).length > 0 ||
      Object.keys(clip.extras ?? {}).length > 0 ||
      clip.rawBones !== undefined ||
      clip.rawBoneValues !== undefined ||
      clip.bonesPresent === true
    if (rawClip !== undefined && !clipHasAuthoredData) {
      animations[id] = rawClip
      continue
    }
    const bones: Record<string, unknown> = {}
    for (const [boneName, channel] of Object.entries(clip.bones)) {
      if (
        clip.rawBoneValues &&
        Object.prototype.hasOwnProperty.call(clip.rawBoneValues, boneName)
      ) {
        bones[boneName] = clip.rawBoneValues[boneName]
      } else {
        bones[boneName] = serializeBoneChannel(
          options.bake === false
            ? channel
            : {
                ...channel,
                position: bakeBezierChannel(channel.position, channel.editorBezier?.position),
                rotation: bakeBezierChannel(channel.rotation, channel.editorBezier?.rotation),
                scale: bakeBezierChannel(channel.scale, channel.editorBezier?.scale)
              }
        )
      }
    }
    const bonesValue = clip.rawBones !== undefined ? clip.rawBones : bones
    const serializedClip: Record<string, unknown> = {
      ...clip.extras,
      ...(clip.loop !== undefined ? { loop: clip.loop } : {}),
      ...(clip.animation_length !== undefined ? { animation_length: clip.animation_length } : {}),
      ...(clip.start_delay !== undefined ? { start_delay: clip.start_delay } : {}),
      ...(clip.loop_delay !== undefined ? { loop_delay: clip.loop_delay } : {}),
      ...(clip.anim_time_update !== undefined ? { anim_time_update: clip.anim_time_update } : {}),
      ...(clip.blend_weight !== undefined ? { blend_weight: clip.blend_weight } : {}),
      ...(clip.override_previous_animation !== undefined
        ? { override_previous_animation: clip.override_previous_animation }
        : {})
    }
    if (
      clip.bonesPresent !== false ||
      clip.rawBones !== undefined ||
      Object.keys(bones).length > 0
    ) {
      serializedClip.bones = bonesValue
    }
    animations[id] = serializedClip
  }
  const serializedAnimations =
    document.rawAnimations !== undefined && Object.keys(animations).length === 0
      ? document.rawAnimations
      : animations
  return {
    format_version: document.formatVersion || '1.8.0',
    ...document.extras,
    animations: serializedAnimations
  }
}

export function serializeAnimationDocument(
  document: AnimationDocument,
  options: { bake?: boolean } = {}
): string {
  return `${JSON.stringify(animationDocumentValue(document, options), null, 2)}\n`
}

export function cloneAnimationDocument(document: AnimationDocument): AnimationDocument {
  // The JSON round trip drops optional fields set to `undefined`.
  return JSON.parse(JSON.stringify(document)) as AnimationDocument
}

/** Merge imported clips without replacing an existing identifier or its data. */
export function mergeAnimationDocuments(
  target: AnimationDocument,
  incoming: AnimationDocument,
  options?: { prefix?: string }
): AnimationDocument {
  const next = {
    ...target,
    animations: { ...target.animations },
    ...(target.rawAnimationValues ? { rawAnimationValues: { ...target.rawAnimationValues } } : {})
  }
  const prefix = options?.prefix?.trim() ?? ''
  for (const [sourceId, clip] of Object.entries(incoming.animations)) {
    const base = prefix ? `${prefix}.${sourceId}` : sourceId
    let id = base
    let suffix = 2
    while (Object.prototype.hasOwnProperty.call(next.animations, id)) {
      id = `${base}_${suffix++}`
    }
    next.animations[id] = cloneAnimationDocument({
      formatVersion: incoming.formatVersion,
      animations: { clip },
      extras: {}
    }).animations.clip!
    if (
      incoming.rawAnimationValues &&
      Object.prototype.hasOwnProperty.call(incoming.rawAnimationValues, sourceId)
    ) {
      next.rawAnimationValues ??= {}
      next.rawAnimationValues[id] = incoming.rawAnimationValues[sourceId]
    }
  }
  return next
}

function isConstantChannel(value: unknown): value is AnimationSimpleValue {
  return (
    typeof value === 'number' ||
    typeof value === 'string' ||
    isVec3Expr(value) ||
    isMolangExpressionObject(value)
  )
}

function ensureVectorChannel(
  channel: AnimationBoneChannel,
  key: 'position' | 'rotation' | 'scale',
  time: number
): Record<string, AnimationKeyframeValue> {
  const existing = channel[key]
  if (isKeyframeMap(existing)) return existing
  // Promote constant channel to a map at stamp 0 so we can add keys.
  const created: Record<string, AnimationKeyframeValue> = {}
  if (isConstantChannel(existing)) {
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
function materializeNeutralChannelStart(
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
    const maxTime = extendedLength(clip, next, time)
    if (maxTime > 0) next.animation_length = maxTime
    if (next.animation_length !== prevLength) changed = true
  }
  return {
    clip: next,
    changed,
    blockedReason: blockedReasons.length > 0 ? blockedReasons.join(' ') : null
  }
}

/**
 * Insert or replace vector keyframes at `time` for the given poses.
 * Preserves Molang / object keys at other timestamps and bone extras. Callers
 * can restrict the write to one channel and materialize Bedrock's neutral
 * start key for delayed editor-authored keys.
 */
export function setPoseKeyframes(
  clip: AnimationClip,
  time: number,
  poses: Record<string, BonePose>,
  options?: {
    channels?: readonly (keyof BonePose)[]
    materializeStart?: boolean
  }
): AnimationClip {
  return setPoseKeyframesWithResult(clip, time, poses, options).clip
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
  for (const trackName of EVENT_TRACK_NAMES) {
    const track = clip.extras?.[trackName]
    if (!track || typeof track !== 'object' || Array.isArray(track)) continue
    for (const stamp of Object.keys(track as Record<string, unknown>)) {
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

/** Return typed Bedrock event tracks while keeping unknown clip fields opaque. */
export function animationEventTracks(
  clip: AnimationClip
): Array<{ name: AnimationEventTrackName; track: AnimationEventTrack }> {
  return ANIMATION_EVENT_TRACK_NAMES.flatMap(name => {
    const value = clip.extras?.[name]
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    return [{ name, track: value as AnimationEventTrack }]
  })
}

/** Insert or replace one sound, particle, or timeline event without rewriting other fields. */
export function setAnimationEvent(
  clip: AnimationClip,
  name: AnimationEventTrackName,
  time: number,
  value: AnimationEventValue
): AnimationClip {
  const next = editClip(clip, [], [], [name])
  const extras = next.extras ?? (next.extras = {})
  const track =
    extras[name] && typeof extras[name] === 'object' && !Array.isArray(extras[name])
      ? (extras[name] as AnimationEventTrack)
      : ((extras[name] = {}) as AnimationEventTrack)
  track[keyframeStamp(track, time)] = value
  const maxTime = extendedLength(clip, next, time)
  if (maxTime > 0) next.animation_length = maxTime
  return next
}

/** Remove one event stamp and leave the track absent when it becomes empty. */
export function removeAnimationEvent(
  clip: AnimationClip,
  name: AnimationEventTrackName,
  time: number
): AnimationClip {
  const next = editClip(clip, [], [], [name])
  const track = next.extras?.[name]
  if (!track || typeof track !== 'object' || Array.isArray(track)) return next
  const eventMap = track as AnimationEventTrack
  delete eventMap[keyframeStamp(eventMap, time)]
  if (Object.keys(track).length === 0) delete next.extras![name]
  return next
}

type AnimationEventMoveResult = {
  clip: AnimationClip
  changed: boolean
  conflict: boolean
}

function hasMoveDestination(keys: string[], requested: number, stored: number): boolean {
  return keys.some(key => timesEqual(Number(key), requested) || timesEqual(Number(key), stored))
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
  const track = next.extras?.[name]
  if (!track || typeof track !== 'object' || Array.isArray(track)) {
    return { clip: next, changed: false, conflict: false }
  }
  const eventMap = track as Record<string, AnimationEventValue>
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
    if (Object.prototype.hasOwnProperty.call(clip.bones, from)) {
      const renamed = clip.bones[from]
      delete clip.bones[from]
      clip.bones[to] = renamed!
    }
    if (clip.rawBoneValues && Object.prototype.hasOwnProperty.call(clip.rawBoneValues, from)) {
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
    clip =>
      Object.prototype.hasOwnProperty.call(clip.bones, from) &&
      Object.prototype.hasOwnProperty.call(clip.bones, to)
  )
}

export function roundedAnimationTime(time: number): number {
  return Math.round(time * 100) / 100
}

// Keep the authored spelling used by Bézier handles. New channels must
// address the selected time, even when it falls between timeline steps.
function keyframeStamp(map: Record<string, unknown>, time: number): string {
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

function timesEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6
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
    bones ? [] : EVENT_TRACK_NAMES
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
    for (const trackName of EVENT_TRACK_NAMES) {
      const track = next.extras?.[trackName]
      if (!track || typeof track !== 'object' || Array.isArray(track)) continue
      const eventMap = track as Record<string, unknown>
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
  if (!channel || Object.prototype.hasOwnProperty.call(channel.extras ?? {}, channelKey))
    return false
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
  if (
    next.rawBones !== undefined ||
    Object.prototype.hasOwnProperty.call(next.rawBoneValues ?? {}, bone)
  )
    return clip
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
    if (excluded.has(bone) || Object.prototype.hasOwnProperty.call(next.rawBoneValues ?? {}, bone))
      continue
    if (removeBoneChannelKey(next, bone, time, channelKey)) changed = true
  }
  return changed ? next : clip
}

/** Remove all authored animation data for one bone, without touching geometry. */
export function removeAnimationBoneData(clip: AnimationClip, boneName: string): AnimationClip {
  const next = editClip(clip, [], [])
  // Opaque bone containers are deliberately left untouched. Removing one
  // entry would require rewriting data this editor cannot understand safely.
  if (
    next.rawBones !== undefined ||
    Object.prototype.hasOwnProperty.call(next.rawBoneValues ?? {}, boneName)
  )
    return clip
  if (!Object.prototype.hasOwnProperty.call(next.bones, boneName)) return clip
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
    bones ? [] : EVENT_TRACK_NAMES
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
      if (fromTime === 0 && isConstantChannel(channel[key]))
        ensureVectorChannel(channel, key, fromTime)
      const mod = channel[key]
      if (!isKeyframeMap(mod)) continue
      if (collides(mod)) {
        return clip
      }
    }
  }

  if (filter === null)
    for (const trackName of EVENT_TRACK_NAMES) {
      const track = next.extras?.[trackName]
      if (!track || typeof track !== 'object' || Array.isArray(track)) continue
      const eventMap = track as Record<string, unknown>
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
    for (const trackName of EVENT_TRACK_NAMES) {
      const track = next.extras?.[trackName]
      if (!track || typeof track !== 'object' || Array.isArray(track)) continue
      const eventMap = track as Record<string, unknown>
      let value: unknown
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

/**
 * Convert a document into clips the model-viewer animator can tick.
 * Preserves vector, Molang, object keyframes, and constant channels.
 */
export function toViewerAnimationClips(
  document: AnimationDocument
): Record<string, Record<string, unknown>> {
  const clips: Record<string, Record<string, unknown>> = {}
  for (const [id, clip] of Object.entries(document.animations)) {
    const bones: Record<string, Record<string, unknown>> = {}
    for (const [boneName, channel] of Object.entries(clip.bones)) {
      const bone: Record<string, unknown> = { ...(channel.extras ?? {}) }
      for (const key of ['position', 'rotation', 'scale'] as const) {
        const mod = bakeBezierChannel(channel[key], channel.editorBezier?.[key])
        if (mod === undefined) continue
        if (!isKeyframeMap(mod)) {
          const viewerValue = toViewerKeyframeValue(mod)
          if (viewerValue !== undefined) bone[key] = viewerValue
          continue
        }
        const converted: Record<string, unknown> = {}
        for (const [stamp, value] of Object.entries(mod)) {
          const viewerValue = toViewerKeyframeValue(value)
          if (viewerValue !== undefined) converted[stamp] = viewerValue
        }
        if (Object.keys(converted).length > 0) bone[key] = converted
      }
      bones[boneName] = bone
    }
    const length = inferredAnimationLength(clip)
    clips[id] = {
      ...clip.extras,
      loop: clip.loop ?? false,
      animation_length: length > 0 ? length : 1,
      ...(clip.start_delay !== undefined ? { start_delay: clip.start_delay } : {}),
      ...(clip.loop_delay !== undefined ? { loop_delay: clip.loop_delay } : {}),
      ...(clip.anim_time_update ? { anim_time_update: clip.anim_time_update } : {}),
      ...(clip.blend_weight !== undefined ? { blend_weight: clip.blend_weight } : {}),
      ...(clip.override_previous_animation ? { override_previous_animation: true } : {}),
      bones
    }
  }
  return clips
}

function toViewerKeyframeValue(
  value: AnimationKeyframeValue
): number | AnimationVec3 | string | Record<string, unknown> | undefined {
  value = normalizeMolangExpressions(value)
  if (typeof value === 'number') return value
  if (Array.isArray(value) && value.length >= 3) {
    return [
      typeof value[0] === 'string' ? value[0] : Number(value[0]) || 0,
      typeof value[1] === 'string' ? value[1] : Number(value[1]) || 0,
      typeof value[2] === 'string' ? value[2] : Number(value[2]) || 0
    ]
  }
  if (Array.isArray(value)) return undefined
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = { ...value }
    for (const side of ['pre', 'post'] as const) {
      const vec = (value as Record<string, unknown>)[side]
      if (Array.isArray(vec) && vec.length >= 3) {
        out[side] = [
          typeof vec[0] === 'string' ? vec[0] : Number(vec[0]) || 0,
          typeof vec[1] === 'string' ? vec[1] : Number(vec[1]) || 0,
          typeof vec[2] === 'string' ? vec[2] : Number(vec[2]) || 0
        ]
      }
    }
    return out
  }
  return undefined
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

type KeyframeChannelKind = 'vector' | 'molang' | 'object' | 'opaque' | 'missing'

export type AnimationKeyframeSide = 'pre' | 'post'
export type AnimationKeyframeFormat = 'simple' | 'prepost'

export type BoneKeyframeChannelDetail = {
  kind: KeyframeChannelKind
  format: AnimationKeyframeFormat
  /** Vector value when kind === 'vector'. */
  vector: [number, number, number] | null
  /** Molang string when kind === 'molang'. */
  molang: string | null
  /** Object keyframe fields when kind === 'object'. */
  object: {
    lerp_mode?: string
    pre?: AnimationKeyframeValue
    post?: AnimationKeyframeValue
    raw: Record<string, unknown>
  } | null
}

export type BoneKeyframeSideDetail = {
  kind: 'vector' | 'molang' | 'opaque' | 'missing'
  /** Numeric or Molang-capable components for vector-like values. */
  components: NormalizedMolang<AnimationVec3> | null
  /** A scalar Molang expression when the authored value is a string. */
  molang: string | null
  /** The value shown by the inspector, including inherited fallback values. */
  raw: AnimationKeyframeValue | null
  /** True when the shown value comes from the other side or a plain key. */
  inherited: boolean
}

type BoneKeyframeDetail = {
  position: BoneKeyframeChannelDetail
  rotation: BoneKeyframeChannelDetail
  scale: BoneKeyframeChannelDetail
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

function channelDetailAt(
  authored: AnimationChannelValue | undefined,
  time: number
): BoneKeyframeChannelDetail {
  const mod = normalizeMolangExpressions(authored)
  const empty: BoneKeyframeChannelDetail = {
    kind: 'missing',
    format: 'simple',
    vector: null,
    molang: null,
    object: null
  }
  if (mod == null) return empty
  if (!isKeyframeMap(mod)) {
    if (typeof mod === 'number') {
      return {
        kind: 'vector',
        format: 'simple',
        vector: [mod, mod, mod],
        molang: null,
        object: null
      }
    }
    if (isVec3(mod)) {
      return {
        kind: 'vector',
        format: 'simple',
        vector: [mod[0], mod[1], mod[2]],
        molang: null,
        object: null
      }
    }
    if (typeof mod === 'string') {
      return { kind: 'molang', format: 'simple', vector: null, molang: mod, object: null }
    }
    if (isVec3Expr(mod)) {
      return {
        kind: 'molang',
        format: 'simple',
        vector: null,
        molang: null,
        object: null
      }
    }
    return empty
  }
  const value = keyframeValueAt(mod, time)
  if (value !== undefined) {
    if (isVec3(value)) {
      return {
        kind: 'vector',
        format: 'simple',
        vector: [value[0], value[1], value[2]],
        molang: null,
        object: null
      }
    }
    if (typeof value === 'number') {
      return {
        kind: 'vector',
        format: 'simple',
        vector: [value, value, value],
        molang: null,
        object: null
      }
    }
    if (typeof value === 'string') {
      return { kind: 'molang', format: 'simple', vector: null, molang: value, object: null }
    }
    if (isVec3Expr(value)) {
      return {
        kind: 'molang',
        format: 'simple',
        vector: null,
        molang: null,
        object: null
      }
    }
    if (value && typeof value === 'object') {
      const raw = value as Record<string, unknown>
      return {
        kind: 'object',
        format: 'prepost',
        vector: null,
        molang: null,
        object: {
          lerp_mode: typeof raw.lerp_mode === 'string' ? raw.lerp_mode : undefined,
          pre: (raw.pre as AnimationKeyframeValue | undefined) ?? undefined,
          post: (raw.post as AnimationKeyframeValue | undefined) ?? undefined,
          raw
        }
      }
    }
    return { ...empty, kind: 'opaque' }
  }
  return empty
}

export function getBoneKeyframeChannelDetail(
  clip: AnimationClip,
  bone: string,
  time: number
): BoneKeyframeDetail {
  const channel = clip.bones[bone]
  return {
    position: channelDetailAt(channel?.position, time),
    rotation: channelDetailAt(channel?.rotation, time),
    scale: channelDetailAt(channel?.scale, time)
  }
}

function keyframeValueAt(
  mod: AnimationChannelValue | undefined,
  time: number
): AnimationKeyframeValue | undefined {
  if (mod === undefined) return undefined
  if (!isKeyframeMap(mod)) return Math.abs(time) < 1e-6 ? mod : undefined
  return mod[keyframeStamp(mod, time)]
}

function sideDetailFromValue(
  authored: AnimationKeyframeValue | undefined,
  inherited: boolean
): BoneKeyframeSideDetail {
  const value = normalizeMolangExpressions(authored)
  if (value === undefined) {
    return { kind: 'missing', components: null, molang: null, raw: null, inherited }
  }
  if (typeof value === 'number') {
    return {
      kind: 'vector',
      components: [value, value, value],
      molang: null,
      raw: value,
      inherited
    }
  }
  if (typeof value === 'string') {
    return { kind: 'molang', components: null, molang: value, raw: value, inherited }
  }
  if (isVec3Expr(value)) {
    const kind = value.some(component => typeof component === 'string') ? 'molang' : 'vector'
    return {
      kind,
      components: normalizeMolangExpressions([value[0], value[1], value[2]] as AnimationVec3),
      molang: null,
      raw: value,
      inherited
    }
  }
  return { kind: 'opaque', components: null, molang: null, raw: value, inherited }
}

/** Read one pre/post value using Bedrock's opposite-side fallback semantics. */
export function getBoneKeyframeSideDetail(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  side: AnimationKeyframeSide
): BoneKeyframeSideDetail {
  const channel = clip.bones[bone]
  const value = keyframeValueAt(channel?.[channelKey], time)
  if (value === undefined) return sideDetailFromValue(undefined, false)

  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    isMolangExpressionObject(value)
  ) {
    return sideDetailFromValue(value, true)
  }

  const object = value as Record<string, unknown>
  const direct = object[side] as AnimationKeyframeValue | undefined
  if (direct !== undefined) return sideDetailFromValue(direct, false)
  const opposite = object[side === 'pre' ? 'post' : 'pre'] as AnimationKeyframeValue | undefined
  return sideDetailFromValue(opposite, opposite !== undefined)
}

function isSimpleAnimationValue(value: unknown): value is AnimationSimpleValue {
  return (
    typeof value === 'number' ||
    typeof value === 'string' ||
    isVec3Expr(value) ||
    isMolangExpressionObject(value)
  )
}

/** Whether a missing transform channel can safely be materialized by the editor. */
export function canMaterializeBoneKeyframeChannel(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  locked = false
): boolean {
  if (locked || clip.rawBones !== undefined) return false
  if (Object.prototype.hasOwnProperty.call(clip.rawBoneValues ?? {}, bone)) return false
  if (Object.prototype.hasOwnProperty.call(clip.bones[bone]?.extras ?? {}, channelKey)) return false
  return getBoneKeyframeChannelDetail(clip, bone, time)[channelKey].kind === 'missing'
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
      const track = extras[name]
      if (track && typeof track === 'object' && !Array.isArray(track)) extras[name] = { ...track }
    }
  }
  return next
}

// Once an insertion has established the upper bound, another insertion
// cannot shorten it. Deletions and retiming deliberately start a new bound.
const bounded = new WeakSet<AnimationClip>()
function extendedLength(clip: AnimationClip, next: AnimationClip, time: number) {
  const length = Math.max(
    time,
    next.animation_length ?? 0,
    bounded.has(clip) ? 0 : (keyframeTimesFromClip(next).at(-1) ?? 0)
  )
  bounded.add(next)
  return length
}

function mutateBoneKeyframeChannelRaw(
  next: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: AnimationKeyframeValue,
  options?: AnimationChannelWriteOptions & { replace?: boolean }
): string | undefined {
  if (
    next.rawBones !== undefined ||
    Object.prototype.hasOwnProperty.call(next.rawBoneValues ?? {}, bone)
  )
    return undefined
  const channel = next.bones[bone] ?? (next.bones[bone] = {})
  if (Object.prototype.hasOwnProperty.call(channel.extras ?? {}, channelKey)) return undefined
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
  const maxTime = extendedLength(clip, next, time)
  if (maxTime > 0) next.animation_length = maxTime
  return next
}

function mutateBoneKeyframeChannelValue(
  next: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  value: AnimationSimpleValue,
  options?: AnimationChannelWriteOptions
): { mutated: boolean; changed: boolean } {
  if (
    next.rawBones !== undefined ||
    Object.prototype.hasOwnProperty.call(next.rawBoneValues ?? {}, bone)
  )
    return { mutated: false, changed: false }
  const hadBone = Object.prototype.hasOwnProperty.call(next.bones, bone)
  const prevRawBoneValues = next.rawBoneValues ? Object.keys(next.rawBoneValues).length : 0
  const prevBonesPresent = next.bonesPresent
  const channel = next.bones[bone] ?? (next.bones[bone] = {})
  if (Object.prototype.hasOwnProperty.call(channel.extras ?? {}, channelKey)) {
    if (!hadBone) delete next.bones[bone]
    return { mutated: false, changed: false }
  }
  const prevMod = channel[channelKey]
  const wasMap = isKeyframeMap(prevMod)
  const map = ensureVectorChannel(channel, channelKey, time)
  const stamp = keyframeStamp(map, time)
  const existing = map[stamp]
  if (
    existing &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    !isMolangExpressionObject(existing)
  ) {
    if (prevMod === undefined) delete channel[channelKey]
    else channel[channelKey] = prevMod
    if (!hadBone) delete next.bones[bone]
    return { mutated: false, changed: false }
  }
  delete next.rawBones
  next.bonesPresent = true
  if (next.rawBoneValues) {
    delete next.rawBoneValues[bone]
    if (Object.keys(next.rawBoneValues).length === 0) delete next.rawBoneValues
  }
  const prevCount = Object.keys(map).length
  if (options?.materializeStart) materializeNeutralChannelStart(channel, channelKey, time)
  const targetMap = ensureVectorChannel(channel, channelKey, time)
  const written = preserveMolangVersions(existing, value) as AnimationKeyframeValue
  targetMap[stamp] = written
  const changed =
    !hadBone ||
    !wasMap ||
    prevBonesPresent !== next.bonesPresent ||
    prevRawBoneValues !== (next.rawBoneValues ? Object.keys(next.rawBoneValues).length : 0) ||
    Object.keys(targetMap).length !== prevCount ||
    !jsonEquals(existing, written)
  return { mutated: true, changed }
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
  const { mutated, changed } = mutateBoneKeyframeChannelValue(
    next,
    bone,
    time,
    channelKey,
    value,
    options
  )
  if (!mutated) return clip
  const maxTime = extendedLength(clip, next, time)
  if (maxTime > 0) next.animation_length = maxTime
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
  if (Object.prototype.hasOwnProperty.call(channel?.extras ?? {}, channelKey)) {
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
      if (
        Object.prototype.hasOwnProperty.call(object, 'pre') ||
        Object.prototype.hasOwnProperty.call(object, 'post')
      ) {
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
  const effective = Object.prototype.hasOwnProperty.call(object, 'post') ? object.post : object.pre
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

function mutateBoneKeyframeChannelSide(
  next: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  side: AnimationKeyframeSide,
  value: AnimationKeyframeValue,
  options?: AnimationChannelWriteOptions
): { mutated: boolean; changed: boolean } {
  if (
    next.rawBones !== undefined ||
    Object.prototype.hasOwnProperty.call(next.rawBoneValues ?? {}, bone)
  )
    return { mutated: false, changed: false }
  const hadBone = Object.prototype.hasOwnProperty.call(next.bones, bone)
  const prevRawBoneValues = next.rawBoneValues ? Object.keys(next.rawBoneValues).length : 0
  const prevBonesPresent = next.bonesPresent
  const channel = next.bones[bone] ?? (next.bones[bone] = {})
  if (Object.prototype.hasOwnProperty.call(channel.extras ?? {}, channelKey)) {
    if (!hadBone) delete next.bones[bone]
    return { mutated: false, changed: false }
  }
  const prevMod = channel[channelKey]
  const wasMap = isKeyframeMap(prevMod)
  delete next.rawBones
  next.bonesPresent = true
  if (next.rawBoneValues) {
    delete next.rawBoneValues[bone]
    if (Object.keys(next.rawBoneValues).length === 0) delete next.rawBoneValues
  }
  const map = ensureVectorChannel(channel, channelKey, time)
  const stamp = keyframeStamp(map, time)
  const current = map[stamp]
  const prevCount = Object.keys(map).length
  if (options?.materializeStart) materializeNeutralChannelStart(channel, channelKey, time)
  const object: Record<string, unknown> =
    current &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    !isMolangExpressionObject(current)
      ? { ...(current as Record<string, unknown>) }
      : current === undefined
        ? {}
        : { pre: current, post: current }
  if (value == null) delete object[side]
  else object[side] = preserveMolangVersions(object[side], value)
  const targetMap = ensureVectorChannel(channel, channelKey, time)
  targetMap[stamp] = object
  const changed =
    !hadBone ||
    !wasMap ||
    prevBonesPresent !== next.bonesPresent ||
    prevRawBoneValues !== (next.rawBoneValues ? Object.keys(next.rawBoneValues).length : 0) ||
    Object.keys(targetMap).length !== prevCount ||
    !jsonEquals(current, object)
  return { mutated: true, changed }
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
  const { mutated } = mutateBoneKeyframeChannelSide(
    next,
    bone,
    time,
    channelKey,
    side,
    value,
    options
  )
  if (!mutated) return next
  const maxTime = extendedLength(clip, next, time)
  if (maxTime > 0) next.animation_length = maxTime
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
    Object.prototype.hasOwnProperty.call(draft.rawBoneValues ?? {}, bone) ||
    Object.prototype.hasOwnProperty.call(draft.bones[bone]?.extras ?? {}, channelKey)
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
    !!objectValue &&
    (Object.prototype.hasOwnProperty.call(objectValue, 'pre') ||
      Object.prototype.hasOwnProperty.call(objectValue, 'post'))
  const effectiveObjectValue =
    objectValue && Object.prototype.hasOwnProperty.call(objectValue, 'post')
      ? objectValue.post
      : objectValue?.pre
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
  const { mutated, changed } =
    detail.kind === 'object'
      ? mutateBoneKeyframeChannelSide(draft, bone, time, channelKey, 'post', value, options)
      : mutateBoneKeyframeChannelValue(draft, bone, time, channelKey, value, options)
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
  const maxTime = extendedLength(clip, next, time)
  if (maxTime > 0) next.animation_length = maxTime
  const changed = result.changed || next.animation_length !== prevLength
  return {
    clip: next,
    changed,
    blockedReason: null
  }
}

/** Evaluate a keyframe value to XYZ for inspector preview. */
export function evaluateKeyframePreview(
  value: AnimationKeyframeValue | undefined,
  animTime: number
): [number, number, number] | null {
  value = normalizeMolangExpressions(value)
  if (value == null) return null
  const exec = createAnimationPreviewExecutor(animTime)
  const scratch: [number, number, number] = [0, 0, 0]
  if (typeof value === 'number' || typeof value === 'string' || isVec3Expr(value)) {
    const evaluated = evaluateVec3(value, exec, scratch)
    return [evaluated[0], evaluated[1], evaluated[2]]
  }
  if (value && typeof value === 'object') {
    const post = (value as Record<string, unknown>).post ?? (value as Record<string, unknown>).pre
    if (post == null) return null
    const evaluated = evaluateVec3(post, exec, scratch)
    return [evaluated[0], evaluated[1], evaluated[2]]
  }
  return null
}

export type TransformChannelName = 'position' | 'rotation' | 'scale'

/** Raw keyframe values copied from bones at one timestamp, keyed by bone. */
export type KeyframeClipboard = Record<
  string,
  Partial<Record<TransformChannelName, AnimationKeyframeValue>> & {
    editorBezier?: Partial<Record<TransformChannelName, BezierHandles>>
  }
>

const TRANSFORM_CHANNELS: readonly TransformChannelName[] = ['position', 'rotation', 'scale']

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
    const maxTime = extendedLength(clip, next, time)
    if (maxTime > 0) next.animation_length = maxTime
  }
  return next
}
