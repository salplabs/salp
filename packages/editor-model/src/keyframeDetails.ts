import {
  type AnimationVec3,
  type AnimationKeyframeValue,
  type AnimationChannelValue,
  type AnimationClip,
  isVec3,
  isVec3Expr,
  isKeyframeMap
} from './animationDocument'
import { keyframeStamp } from './animationClip'
import { createAnimationPreviewExecutor, evaluateVec3 } from '@salplabs/model-viewer/core'
import {
  isMolangExpressionObject,
  normalizeMolangExpressions,
  type NormalizedMolang
} from '@salplabs/molang/json'

type KeyframeChannelKind = 'vector' | 'molang' | 'object' | 'opaque' | 'missing'

export type AnimationKeyframeSide = 'pre' | 'post'
export type AnimationKeyframeFormat = 'simple' | 'prepost'

type BoneKeyframeChannelDetail = {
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

type BoneKeyframeSideDetail = {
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

export function channelDetailAt(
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

export function keyframeValueAt(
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

/** Whether a missing transform channel can safely be materialized by the editor. */
export function canMaterializeBoneKeyframeChannel(
  clip: AnimationClip,
  bone: string,
  time: number,
  channelKey: 'position' | 'rotation' | 'scale',
  locked = false
): boolean {
  if (locked || clip.rawBones !== undefined) return false
  if (Object.hasOwn(clip.rawBoneValues ?? {}, bone)) return false
  if (Object.hasOwn(clip.bones[bone]?.extras ?? {}, channelKey)) return false
  return getBoneKeyframeChannelDetail(clip, bone, time)[channelKey].kind === 'missing'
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
