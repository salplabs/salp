import { normalizeMolangExpressions } from '@salplabs/molang/json'
import { bakeBezierChannel } from './animationBezier'
import {
  isKeyframeMap,
  type AnimationDocument,
  type AnimationClip,
  type AnimationKeyframeValue,
  type AnimationVec3
} from './animationDocument'
import { inferredAnimationLength } from './animationClip'

/**
 * Convert a document into clips the model-viewer animator can tick.
 * Preserves vector, Molang, object keyframes, and constant channels.
 */
export function toViewerAnimationClips(
  document: AnimationDocument
): Record<string, Record<string, unknown>> {
  const clips: Record<string, Record<string, unknown>> = {}
  for (const [id, clip] of Object.entries(document.animations))
    clips[id] = toViewerAnimationClip(clip)
  return clips
}

export function toViewerAnimationClip(clip: AnimationClip): Record<string, unknown> {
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
  return {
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

function toViewerKeyframeValue(
  value: AnimationKeyframeValue
): number | AnimationVec3 | string | Record<string, unknown> | undefined {
  value = normalizeMolangExpressions(value)
  if (typeof value === 'number') return value
  if (Array.isArray(value)) return value.length >= 3 ? viewerVector(value) : undefined
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = { ...value }
    for (const side of ['pre', 'post'] as const) {
      const vec = (value as Record<string, unknown>)[side]
      if (Array.isArray(vec) && vec.length >= 3) {
        out[side] = viewerVector(vec)
      }
    }
    return out
  }
  return undefined
}

function viewerVector(value: unknown[]): AnimationVec3 {
  return [
    typeof value[0] === 'string' ? value[0] : Number(value[0]) || 0,
    typeof value[1] === 'string' ? value[1] : Number(value[1]) || 0,
    typeof value[2] === 'string' ? value[2] : Number(value[2]) || 0
  ]
}
