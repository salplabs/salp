/** How a curve's nodes connect. Unknown names read as linear. */
export const CurveType = { Linear: 0, Bezier: 1, CatmullRom: 2, BezierChain: 3 } as const
export type CurveType = (typeof CurveType)[keyof typeof CurveType]

export function curveType(value: unknown): CurveType {
  const type = typeof value === 'string' ? value.toLowerCase() : 'linear'
  if (type === 'bezier') return CurveType.Bezier
  if (type === 'catmull_rom' || type === 'catmull-rom') return CurveType.CatmullRom
  if (type === 'bezier_chain') return CurveType.BezierChain
  return CurveType.Linear
}

function cubicBezier(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const inverse = 1 - t
  return inverse ** 3 * p0 + 3 * inverse ** 2 * t * p1 + 3 * inverse * t ** 2 * p2 + t ** 3 * p3
}

/** The value of evenly spaced nodes at `input` (0–1). */
export function sampleEvenCurve(type: CurveType, values: readonly number[], input: number): number {
  if (type === CurveType.Bezier && values.length >= 4)
    return cubicBezier(values[0]!, values[1]!, values[2]!, values[3]!, input)
  if (type === CurveType.CatmullRom) {
    if (values.length < 4)
      return values[Math.min(values.length - 1, Math.floor(input * values.length))] ?? input
    const segmentCount = values.length - 3
    const amount = input * segmentCount
    const segment = Math.min(segmentCount - 1, Math.floor(amount))
    const index = segment + 1
    const t = amount - segment
    const p0 = values[index - 1]!
    const p1 = values[index]!
    const p2 = values[index + 1]!
    const p3 = values[index + 2]!
    return (
      0.5 *
      (2 * p1 +
        (-p0 + p2) * t +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * t ** 2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * t ** 3)
    )
  }
  const amount = input * (values.length - 1)
  const low = Math.min(values.length - 1, Math.floor(amount))
  const high = Math.min(values.length - 1, low + 1)
  return values[low]! + (values[high]! - values[low]!) * (amount - low)
}

/** One `bezier_chain` segment: its ends, and the slope the curve has at each. */
export function sampleChainSegment(
  t: number,
  span: number,
  from: number,
  to: number,
  fromSlope: number,
  toSlope: number
): number {
  return cubicBezier(from, from + (fromSlope * span) / 3, to - (toSlope * span) / 3, to, t)
}

/** A placed node. The curve can arrive at one value and leave from another. */
type ParticleCurveNode = {
  input: number
  leftValue: number
  rightValue: number
  leftSlope: number
  rightSlope: number
}

/** A curve whose nodes are all plain numbers, so it can be drawn without a running effect. */
export type ParticleCurveShape =
  | { type: CurveType; values: readonly number[]; keyed?: undefined }
  | { type: CurveType; keyed: readonly ParticleCurveNode[]; values?: undefined }

const literal = (value: unknown): number =>
  typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : Number.NaN

/** Read an authored curve. `null` when a node needs Molang, or there are none. */
export function readParticleCurveShape(raw: unknown): ParticleCurveShape | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const curve = raw as Record<string, unknown>
  const type = curveType(curve.type)
  const nodes = curve.nodes
  if (!nodes || typeof nodes !== 'object') return null
  if (Array.isArray(nodes)) {
    const values = nodes.map(node =>
      literal(node && typeof node === 'object' ? (node as Record<string, unknown>).value : node)
    )
    return values.length && values.every(Number.isFinite) ? { type, values } : null
  }
  const keyed: ParticleCurveNode[] = []
  for (const [key, raw] of Object.entries(nodes)) {
    const input = Number(key)
    if (!Number.isFinite(input)) continue
    const node: Record<string, unknown> =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : { value: raw }
    const entry: ParticleCurveNode = {
      input,
      leftValue: literal(node.left_value ?? node.value ?? 0),
      rightValue: literal(node.right_value ?? node.value ?? 0),
      leftSlope: literal(node.left_slope ?? node.slope ?? 0),
      rightSlope: literal(node.right_slope ?? node.slope ?? 0)
    }
    if (!Object.values(entry).every(Number.isFinite)) return null
    keyed.push(entry)
  }
  keyed.sort((left, right) => left.input - right.input)
  return keyed.length ? { type, keyed } : null
}

/** The curve's value at `input` (0–1), the same number the running effect computes. */
export function sampleParticleCurve(shape: ParticleCurveShape, input: number): number {
  const at = Math.max(0, Math.min(1, input))
  if (shape.values) return sampleEvenCurve(shape.type, shape.values, at)
  const nodes = shape.keyed
  if (at <= nodes[0]!.input) return nodes[0]!.rightValue
  for (let index = 1; index < nodes.length; index++) {
    const left = nodes[index - 1]!
    const right = nodes[index]!
    if (at > right.input) continue
    const span = Math.max(0.000001, right.input - left.input)
    const t = (at - left.input) / span
    return shape.type === CurveType.BezierChain
      ? sampleChainSegment(
          t,
          span,
          left.rightValue,
          right.leftValue,
          left.rightSlope,
          right.leftSlope
        )
      : left.rightValue + (right.leftValue - left.rightValue) * t
  }
  return nodes.at(-1)!.leftValue
}
