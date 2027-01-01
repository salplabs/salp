import { type AnimationChannelValue, type AnimationVec3 } from './animationDocument'

export type BezierVec3 = [number, number, number]
export type BezierHandles = {
  leftTime: BezierVec3
  leftValue: BezierVec3
  rightTime: BezierVec3
  rightValue: BezierVec3
  linked: boolean
}
export type BezierKeyframes = Record<string, BezierHandles>

export function numericAnimationVector(value: unknown): BezierVec3 | null {
  if (typeof value === 'number' && Number.isFinite(value)) return [value, value, value]
  if (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every(entry => typeof entry === 'number' && Number.isFinite(entry))
  ) {
    return [...value] as BezierVec3
  }
  return null
}

export function validBezierHandles(value: unknown): value is BezierHandles {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.linked === 'boolean' &&
    ['leftTime', 'leftValue', 'rightTime', 'rightValue'].every(key => {
      const vector = record[key]
      return (
        Array.isArray(vector) &&
        vector.length === 3 &&
        vector.every(entry => typeof entry === 'number' && Number.isFinite(entry))
      )
    }) &&
    (record.leftTime as number[]).every(time => time <= 0) &&
    (record.rightTime as number[]).every(time => time >= 0)
  )
}

export function defaultBezierHandles(before: number, after: number): BezierHandles {
  const left = before > 0 ? -before / 3 : 0
  const right = Math.max(0, after) / 3
  return {
    leftTime: [left, left, left],
    rightTime: [right, right, right],
    leftValue: [0, 0, 0],
    rightValue: [0, 0, 0],
    linked: false
  }
}

function cubic(a: number, b: number, c: number, d: number, t: number): number {
  const s = 1 - t
  return s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d
}

/** Evaluate each value axis at a time, including horizontal handle offsets. */
export function sampleBezierSegment(
  from: { time: number; value: BezierVec3; handles?: BezierHandles },
  to: { time: number; value: BezierVec3; handles?: BezierHandles },
  time: number
): BezierVec3 {
  const duration = to.time - from.time
  if (!(duration > 0) || time <= from.time) return [...from.value]
  if (time >= to.time) return [...to.value]
  const fraction = (time - from.time) / duration
  return from.value.map((value, axis) => {
    const x1 = from.handles ? Math.min(1, from.handles.rightTime[axis]! / duration) : 1 / 3
    const x2 = to.handles ? Math.max(0, 1 + to.handles.leftTime[axis]! / duration) : 2 / 3
    const y1 = from.handles
      ? value + from.handles.rightValue[axis]!
      : value + (to.value[axis]! - value) / 3
    const y2 = to.handles
      ? to.value[axis]! + to.handles.leftValue[axis]!
      : value + (2 * (to.value[axis]! - value)) / 3
    let low = 0
    let high = 1
    for (let iteration = 0; iteration < 40; iteration++) {
      const t = (low + high) / 2
      if (cubic(0, x1, x2, 1, t) < fraction) low = t
      else high = t
    }
    return cubic(value, y1, y2, to.value[axis]!, (low + high) / 2)
  }) as BezierVec3
}

/** Bake only Bézier segments; preserve every other authored key verbatim. */
export function bakeBezierChannel(
  value: AnimationChannelValue | undefined,
  handles: BezierKeyframes | undefined
): AnimationChannelValue | undefined {
  if (
    !handles ||
    !Object.keys(handles).length ||
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  )
    return value
  const keys = Object.entries(value)
    .map(([stamp, raw]) => ({ stamp, time: Number(stamp), value: numericAnimationVector(raw) }))
    .filter(key => Number.isFinite(key.time))
    .sort((a, b) => a.time - b.time)
  const baked = { ...value }
  for (let index = 1; index < keys.length; index++) {
    const a = keys[index - 1]!
    const b = keys[index]!
    const left = handles[a.stamp]
    const right = handles[b.stamp]
    if ((!left && !right) || !a.value || !b.value || b.time <= a.time) continue
    if ((left && !validBezierHandles(left)) || (right && !validBezierHandles(right))) continue
    const from = { time: a.time, value: a.value, handles: left }
    const to = { time: b.time, value: b.value, handles: right }
    const samples: Array<{ time: number; value: BezierVec3 }> = []
    const subdivide = (t0: number, v0: BezierVec3, t1: number, v1: BezierVec3, depth: number) => {
      const probes = [0.25, 0.5, 0.75].map(fraction => {
        const time = t0 + (t1 - t0) * fraction
        const value = sampleBezierSegment(from, to, time)
        const error = Math.max(
          ...value.map((entry, axis) =>
            Math.abs(entry - (v0[axis]! + (v1[axis]! - v0[axis]!) * fraction))
          )
        )
        return { time, value, error }
      })
      if (depth < 16 && t1 - t0 > 0.000002 && probes.some(probe => probe.error > 0.001)) {
        const mid = probes[1]!
        subdivide(t0, v0, mid.time, mid.value, depth + 1)
        samples.push(mid)
        subdivide(mid.time, mid.value, t1, v1, depth + 1)
      }
    }
    subdivide(a.time, a.value, b.time, b.value, 0)
    for (const sample of samples) {
      const stamp = String(Number(sample.time.toFixed(6)))
      if (Number(stamp) <= a.time || Number(stamp) >= b.time) continue
      baked[stamp] = sample.value.map(entry => Number(entry.toFixed(6))) as AnimationVec3
    }
  }
  return baked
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
