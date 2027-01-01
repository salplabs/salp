import { isMolangExpressionObject, type VersionedMolangExpression } from '@salplabs/molang/json'
import { bakeBezierChannel, type BezierKeyframes } from './animationBezier'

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

export type AnimationBoneChannel = {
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

function withoutKeys(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const result = { ...value }
  for (const key of keys) delete result[key]
  return result
}

export function isVec3(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    typeof value[2] === 'number'
  )
}

/** Numeric and/or Molang components, e.g. `["math.sin(...)", 0, 0]`. */
export function isVec3Expr(value: unknown): value is AnimationVec3 {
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
    else if (Object.hasOwn(bone, key)) extras[key] = bone[key]
  }
  if (Object.keys(extras).length > 0) channel.extras = extras
  return channel
}

export function parseAnimationDocument(
  text: string,
  parseJsonc?: (input: string) => Promise<unknown>
): Promise<AnimationDocument> {
  const parse = parseJsonc ?? (async (input: string) => JSON.parse(input))
  return parse(text).then(parseAnimationValue)
}

export function parseAnimationValue(value: unknown): AnimationDocument {
  const root = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const hasAnimations = Object.hasOwn(root, 'animations')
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
    const hasBones = Object.hasOwn(clip, 'bones')
    const bonesIsObject =
      !!clip.bones && typeof clip.bones === 'object' && !Array.isArray(clip.bones)
    const bonesRaw = (bonesIsObject ? clip.bones : {}) as Record<string, unknown>
    const bones: Record<string, AnimationBoneChannel> = {}
    const rawBoneValues: Record<string, unknown> = {}
    for (const [boneName, boneValue] of Object.entries(bonesRaw)) {
      const boneIsObject = !!boneValue && typeof boneValue === 'object' && !Array.isArray(boneValue)
      if (!boneIsObject) rawBoneValues[boneName] = boneValue
      const bone = (boneIsObject ? boneValue : {}) as Record<string, unknown>
      bones[boneName] = parseBoneChannel(bone)
    }
    const hasLoop = Object.hasOwn(clip, 'loop')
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
    const hasOverride = Object.hasOwn(clip, 'override_previous_animation')
    const parsedOverride =
      typeof clip.override_previous_animation === 'boolean'
        ? clip.override_previous_animation
        : undefined
    if (hasOverride && parsedOverride === undefined) {
      clipExtras.override_previous_animation = clip.override_previous_animation
    }
    if (Object.hasOwn(clip, 'animation_length') && typeof clip.animation_length !== 'number') {
      clipExtras.animation_length = clip.animation_length
    }
    if (
      Object.hasOwn(clip, 'anim_time_update') &&
      typeof clip.anim_time_update !== 'string' &&
      !isMolangExpressionObject(clip.anim_time_update)
    ) {
      clipExtras.anim_time_update = clip.anim_time_update
    }
    if (
      Object.hasOwn(clip, 'start_delay') &&
      typeof clip.start_delay !== 'string' &&
      !isMolangExpressionObject(clip.start_delay)
    ) {
      clipExtras.start_delay = clip.start_delay
    }
    if (
      Object.hasOwn(clip, 'loop_delay') &&
      typeof clip.loop_delay !== 'string' &&
      !isMolangExpressionObject(clip.loop_delay)
    ) {
      clipExtras.loop_delay = clip.loop_delay
    }
    if (
      Object.hasOwn(clip, 'blend_weight') &&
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
        typeof clip.anim_time_update === 'string' || isMolangExpressionObject(clip.anim_time_update)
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
  if (Object.hasOwn(root, 'format_version') && typeof root.format_version !== 'string') {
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
      if (clip.rawBoneValues && Object.hasOwn(clip.rawBoneValues, boneName)) {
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

export function serializeAnimationDocument(document: AnimationDocument): string {
  return `${JSON.stringify(animationDocumentValue(document), null, 2)}\n`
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
    while (Object.hasOwn(next.animations, id)) {
      id = `${base}_${suffix++}`
    }
    next.animations[id] = cloneAnimationDocument({
      formatVersion: incoming.formatVersion,
      animations: { clip },
      extras: {}
    }).animations.clip!
    if (incoming.rawAnimationValues && Object.hasOwn(incoming.rawAnimationValues, sourceId)) {
      next.rawAnimationValues ??= {}
      next.rawAnimationValues[id] = incoming.rawAnimationValues[sourceId]
    }
  }
  return next
}

export function isSimpleAnimationValue(value: unknown): value is AnimationSimpleValue {
  return (
    typeof value === 'number' ||
    typeof value === 'string' ||
    isVec3Expr(value) ||
    isMolangExpressionObject(value)
  )
}

export type TransformChannelName = 'position' | 'rotation' | 'scale'

export const TRANSFORM_CHANNELS: readonly TransformChannelName[] = ['position', 'rotation', 'scale']
