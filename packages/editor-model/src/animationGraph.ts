import {
  cloneAnimationDocument,
  type AnimationClip,
  type TransformChannelName
} from './animationEditor'
import { defaultBezierHandles, numericAnimationVector, type BezierHandles } from './animationBezier'

type GraphVec3 = [number, number, number]

/** One authored keyframe of a bone channel as the graph editor sees it. */
export type GraphKeyframe = {
  time: number
  /** Numeric value per axis; null for axes driven by Molang. */
  value: [number | null, number | null, number | null]
  /** True when the key is a plain number/vector the graph can drag. */
  editable: boolean
  bezier?: BezierHandles
  interpolation?: 'linear' | 'catmullrom' | 'bezier'
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function axesOf(value: unknown): [number | null, number | null, number | null] {
  if (typeof value === 'number') return [value, value, value]
  if (Array.isArray(value)) return [numeric(value[0]), numeric(value[1]), numeric(value[2])]
  return [null, null, null]
}

/** Keyframes of `bone`'s `channel`, sorted by time. Pre/post keys show their post value. */
export function graphKeyframes(
  clip: AnimationClip | null | undefined,
  bone: string,
  channel: TransformChannelName
): GraphKeyframe[] {
  const mod = clip?.bones[bone]?.[channel]
  if (!mod || typeof mod !== 'object' || Array.isArray(mod)) return []
  return Object.entries(mod as Record<string, unknown>)
    .map(([stamp, raw]): GraphKeyframe => {
      const time = Number(stamp)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>
        const value = axesOf(record.post ?? record.pre)
        const continuous =
          record.pre === undefined ||
          record.post === undefined ||
          JSON.stringify(record.pre) === JSON.stringify(record.post)
        return {
          time,
          value,
          editable:
            continuous &&
            value.every(entry => entry !== null) &&
            Object.keys(record).every(key => ['pre', 'post', 'lerp_mode'].includes(key)),
          ...(record.lerp_mode === 'catmullrom' ? { interpolation: 'catmullrom' as const } : {})
        }
      }
      const value = axesOf(raw)
      const bezier = clip?.bones[bone]?.editorBezier?.[channel]?.[stamp]
      return {
        time,
        value,
        editable: numericAnimationVector(raw) !== null,
        ...(bezier ? { bezier, interpolation: 'bezier' as const } : {})
      }
    })
    .filter(key => Number.isFinite(key.time))
    .sort((a, b) => a.time - b.time)
}

/** Write one axis of a plain vector key, keeping the other two axes. */
export function setGraphKeyframeAxis(
  clip: AnimationClip,
  bone: string,
  channel: TransformChannelName,
  time: number,
  axis: 0 | 1 | 2,
  value: number
): AnimationClip {
  const key = graphKeyframes(clip, bone, channel).find(entry => Math.abs(entry.time - time) < 1e-6)
  if (!key?.editable || !Number.isFinite(value)) return clip
  const vector = [...key.value] as GraphVec3
  vector[axis] = Number(value.toFixed(4))
  const mod = clip.bones[bone]?.[channel]
  const stamp =
    mod && typeof mod === 'object' && !Array.isArray(mod)
      ? Object.keys(mod).find(entry => Math.abs(Number(entry) - time) < 1e-6)
      : undefined
  const raw =
    stamp !== undefined && mod && typeof mod === 'object' && !Array.isArray(mod)
      ? mod[stamp]
      : undefined
  if (
    stamp === undefined ||
    clip.rawBones !== undefined ||
    clip.rawBoneValues?.[bone] !== undefined ||
    clip.bones[bone]?.extras?.[channel] !== undefined
  )
    return clip
  const next = cloneAnimationDocument({ formatVersion: '1.8.0', animations: { clip }, extras: {} })
    .animations.clip!
  const target = next.bones[bone]![channel] as Record<string, unknown>
  target[stamp] =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? {
          ...raw,
          ...(raw.pre !== undefined ? { pre: vector } : {}),
          ...(raw.post !== undefined || raw.pre === undefined ? { post: vector } : {})
        }
      : vector
  return next
}

export type GraphKeyframeEdit = { from: number; to: number; axis?: 0 | 1 | 2; value?: number }
export type GraphEditResult = { clip: AnimationClip; error: string | null }

/** Move just this channel's raw key and change its value as one atomic edit. */
export function editGraphKeyframe(
  clip: AnimationClip,
  bone: string,
  channel: TransformChannelName,
  edit: GraphKeyframeEdit
): GraphEditResult {
  const fail = (error: string): GraphEditResult => ({ clip, error })
  if (
    !Number.isFinite(edit.to) ||
    edit.to < 0 ||
    !Number.isFinite(edit.from) ||
    (edit.value !== undefined && !Number.isFinite(edit.value))
  )
    return fail('Invalid keyframe time or value.')
  const owner = clip.bones[bone]
  const mod = owner?.[channel]
  if (
    clip.rawBones !== undefined ||
    clip.rawBoneValues?.[bone] !== undefined ||
    owner?.extras?.[channel] !== undefined ||
    !mod ||
    typeof mod !== 'object' ||
    Array.isArray(mod)
  )
    return fail('This channel cannot be edited in the graph.')
  const stamp = Object.keys(mod).find(entry => Math.abs(Number(entry) - edit.from) < 1e-6)
  if (stamp === undefined) return fail('The source key no longer exists.')
  const to = Math.abs(edit.to - edit.from) < 1e-6 ? edit.from : Math.round(edit.to * 100) / 100
  const moving = Math.abs(to - edit.from) >= 1e-6
  if (
    moving &&
    Object.keys(mod).some(entry => entry !== stamp && Math.abs(Number(entry) - to) < 1e-6)
  )
    return fail(`A ${channel} key already exists at ${to}s.`)
  const key = graphKeyframes(clip, bone, channel).find(
    entry => Math.abs(entry.time - edit.from) < 1e-6
  )!
  const changingValue =
    edit.axis !== undefined &&
    edit.value !== undefined &&
    key.editable &&
    key.value[edit.axis] !== Number(edit.value.toFixed(4))
  if (!moving && !changingValue) return { clip, error: null }
  let next = changingValue
    ? setGraphKeyframeAxis(clip, bone, channel, edit.from, edit.axis!, edit.value!)
    : cloneAnimationDocument({ formatVersion: '1.8.0', animations: { clip }, extras: {} })
        .animations.clip!
  if (moving) {
    const target = next.bones[bone]![channel] as Record<string, unknown>
    const sourceStamp = Object.keys(target).find(
      entry => Math.abs(Number(entry) - edit.from) < 1e-6
    )!
    target[String(to)] = target[sourceStamp]
    delete target[sourceStamp]
    const handles = next.bones[bone]!.editorBezier?.[channel]
    if (handles?.[stamp]) {
      handles[String(to)] = handles[stamp]!
      delete handles[stamp]
    }
    next.animation_length = Math.max(next.animation_length ?? 0, to)
  }
  return { clip: next, error: null }
}

export function setGraphInterpolation(
  clip: AnimationClip,
  bone: string,
  channel: TransformChannelName,
  time: number,
  interpolation: 'linear' | 'catmullrom' | 'bezier'
): GraphEditResult {
  const keys = graphKeyframes(clip, bone, channel)
  const index = keys.findIndex(key => Math.abs(key.time - time) < 1e-6)
  const key = keys[index]
  if (!key?.editable)
    return {
      clip,
      error: 'Interpolation changes require a numeric key without a pre/post discontinuity.'
    }
  const mod = clip.bones[bone]![channel] as Record<string, unknown>
  const stamp = Object.keys(mod).find(entry => Math.abs(Number(entry) - time) < 1e-6)!
  if (interpolation === 'bezier') {
    for (const neighbor of keys.slice(Math.max(0, index - 1), index + 2)) {
      const neighborStamp = Object.keys(mod).find(
        entry => Math.abs(Number(entry) - neighbor.time) < 1e-6
      )!
      if (neighbor.time !== time && !numericAnimationVector(mod[neighborStamp]))
        return {
          clip,
          error:
            'Bézier keys need numeric, linear neighbors. Convert neighboring keys to Linear first.'
        }
    }
  }
  if (
    interpolation === 'catmullrom' &&
    [keys[index - 1], keys[index + 1]].some(neighbor => neighbor?.bezier)
  ) {
    return {
      clip,
      error: 'Convert neighboring Bézier keys to Linear before switching this key to Smooth.'
    }
  }
  const next = cloneAnimationDocument({ formatVersion: '1.8.0', animations: { clip }, extras: {} })
    .animations.clip!
  const owner = next.bones[bone]!
  const target = owner[channel] as Record<string, unknown>
  const handles = owner.editorBezier?.[channel]
  if (interpolation === 'bezier') {
    const curves = (owner.editorBezier ??= {})
    const channelCurves = (curves[channel] ??= {})
    channelCurves[stamp] ??= defaultBezierHandles(
      time - (keys[index - 1]?.time ?? time),
      (keys[index + 1]?.time ?? time) - time
    )
    target[stamp] = [...key.value]
  } else {
    if (handles) delete handles[stamp]
    // Continuous numeric keys can be represented as plain vectors for Linear.
    target[stamp] =
      interpolation === 'linear'
        ? [...key.value]
        : { post: [...key.value], lerp_mode: 'catmullrom' }
  }
  return { clip: next, error: null }
}

export function setGraphBezierHandle(
  clip: AnimationClip,
  bone: string,
  channel: TransformChannelName,
  time: number,
  axis: 0 | 1 | 2,
  side: 'left' | 'right',
  offset: { time: number; value: number }
): AnimationClip {
  const mod = clip.bones[bone]?.[channel]
  if (
    !mod ||
    typeof mod !== 'object' ||
    Array.isArray(mod) ||
    !Number.isFinite(offset.time) ||
    !Number.isFinite(offset.value)
  )
    return clip
  const stamp = Object.keys(mod).find(entry => Math.abs(Number(entry) - time) < 1e-6)
  if (stamp === undefined || !clip.bones[bone]?.editorBezier?.[channel]?.[stamp]) return clip
  const next = cloneAnimationDocument({ formatVersion: '1.8.0', animations: { clip }, extras: {} })
    .animations.clip!
  const handles = next.bones[bone]!.editorBezier![channel]![stamp]!
  const timeKey = side === 'left' ? 'leftTime' : 'rightTime'
  const valueKey = side === 'left' ? 'leftValue' : 'rightValue'
  handles[timeKey][axis] = side === 'left' ? Math.min(0, offset.time) : Math.max(0, offset.time)
  handles[valueKey][axis] = offset.value
  if (handles.linked) {
    handles[side === 'left' ? 'rightTime' : 'leftTime'][axis] = -handles[timeKey][axis]
    handles[side === 'left' ? 'rightValue' : 'leftValue'][axis] = -offset.value
  }
  return next
}

export function setGraphBezierLinked(
  clip: AnimationClip,
  bone: string,
  channel: TransformChannelName,
  time: number,
  linked: boolean
): AnimationClip {
  const mod = clip.bones[bone]?.[channel]
  if (!mod || typeof mod !== 'object' || Array.isArray(mod)) return clip
  const stamp = Object.keys(mod).find(entry => Math.abs(Number(entry) - time) < 1e-6)
  if (stamp === undefined || !clip.bones[bone]?.editorBezier?.[channel]?.[stamp]) return clip
  const next = cloneAnimationDocument({ formatVersion: '1.8.0', animations: { clip }, extras: {} })
    .animations.clip!
  const handles = next.bones[bone]!.editorBezier![channel]![stamp]!
  handles.linked = linked
  if (linked) {
    handles.leftTime = handles.rightTime.map(value => -value) as GraphVec3
    handles.leftValue = handles.rightValue.map(value => -value) as GraphVec3
  }
  return next
}

/** Value range covering samples and keys with a little headroom; never empty. */
export function graphValueRange(values: Iterable<number | null>): { min: number; max: number } {
  let min = Infinity
  let max = -Infinity
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) continue
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  if (!Number.isFinite(min)) return { min: -1, max: 1 }
  const span = max - min
  const pad = span < 1e-6 ? Math.max(1, Math.abs(max) * 0.1) : span * 0.12
  return { min: min - pad, max: max + pad }
}
