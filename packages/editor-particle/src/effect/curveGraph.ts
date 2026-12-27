import {
  curveType,
  CurveType,
  readParticleCurveShape,
  sampleParticleCurve,
  type ParticleCurveShape
} from '@salpland/particle-renderer/core'
import { childPointer, valueAtPointer } from '@salpland/json-source'
import type { ParticleEffectEdit } from './effectEdits'
import { particleField } from './fields'
import { freeParticleCurveKey, particleCurveReaders, particleValueEdit } from './valueEdits'
import {
  PARTICLE_LIFE_SHARE,
  particleCurveFollowsLife,
  particleCurveName,
  particleValueContext,
  readParticleValue,
  roundParticleNumber,
  type ParticleValue
} from './values'

type Json = Record<string, unknown>
type Source = Json | null | undefined

const COMPONENTS = '/particle_effect/components'
const CURVES = '/particle_effect/curves'
const EPSILON = 1e-6

export type ParticleGraphCurveType = 'linear' | 'smooth' | 'bezier'
/** A key of a curve. `left` and `right` are the slopes on each side of it. */
export type ParticleGraphKey = { time: number; value: number; left: number; right: number }
/**
 * A curve as the graph editor shows it, over 0–1. Linear and smooth keys are
 * evenly spaced, because that is how the game reads them; bezier keys are free.
 */
export type ParticleGraphCurve = {
  type: ParticleGraphCurveType
  keys: readonly ParticleGraphKey[]
  /** The two outer nodes of a smooth curve: they steer its ends and are never reached. */
  outer?: readonly [number, number]
}

const near = (left: number, right: number) => Math.abs(left - right) < EPSILON
const n = roundParticleNumber
const isEnd = (curve: ParticleGraphCurve, index: number) =>
  index === 0 || index === curve.keys.length - 1

/** Evenly spaced keys with the slope each side has under `type`. */
function evenKeys(
  type: 'linear' | 'smooth',
  values: readonly number[],
  outer?: readonly [number, number]
): ParticleGraphKey[] {
  const span = 1 / (values.length - 1)
  const at = (index: number) =>
    index < 0 ? outer![0] : index >= values.length ? outer![1] : values[index]!
  const slope = (from: number, to: number) => (at(to) - at(from)) / ((to - from) * span)
  return values.map((value, index) => {
    const time = index * span
    if (type === 'smooth') {
      const tangent = slope(index - 1, index + 1)
      return { time, value, left: tangent, right: tangent }
    }
    const right = index < values.length - 1 ? slope(index, index + 1) : slope(index - 1, index)
    return { time, value, left: index ? slope(index - 1, index) : right, right }
  })
}

/** Read an authored curve for the graph, or `null` when it cannot be drawn as keys. */
export function readParticleGraphCurve(raw: unknown): ParticleGraphCurve | null {
  const shape = readParticleCurveShape(raw)
  if (!shape) return null
  if (shape.values) {
    const { type, values } = shape
    if (type === CurveType.Bezier) {
      if (values.length !== 4) return null
      const [start, first, second, end] = values as [number, number, number, number]
      const left = (first - start) * 3
      const right = (end - second) * 3
      return {
        type: 'bezier',
        keys: [
          { time: 0, value: start, left, right: left },
          { time: 1, value: end, left: right, right }
        ]
      }
    }
    if (type === CurveType.CatmullRom) {
      if (values.length < 4) return null
      const outer = [values[0]!, values.at(-1)!] as const
      return { type: 'smooth', outer, keys: evenKeys('smooth', values.slice(1, -1), outer) }
    }
    return type === CurveType.Linear && values.length > 1
      ? { type: 'linear', keys: evenKeys('linear', values) }
      : null
  }
  if (shape.type !== CurveType.BezierChain || shape.keyed.length < 2) return null
  // The graph addresses each point by numeric time. Distinct spellings of
  // the same time cannot be written back as separate points.
  if (shape.keyed.some((node, index) => node.input === shape.keyed[index - 1]?.input)) return null
  // A key that jumps has two values, which one dot cannot show.
  if (shape.keyed.some(node => !near(node.leftValue, node.rightValue))) return null
  return {
    type: 'bezier',
    keys: shape.keyed.map(node => ({
      time: node.input,
      value: node.rightValue,
      left: node.leftSlope,
      right: node.rightSlope
    }))
  }
}

function shapeOf(curve: ParticleGraphCurve): ParticleCurveShape {
  const values = curve.keys.map(key => key.value)
  if (curve.type === 'linear') return { type: CurveType.Linear, values }
  if (curve.type === 'smooth') {
    const [first, last] = curve.outer!
    return { type: CurveType.CatmullRom, values: [first, ...values, last] }
  }
  return {
    type: CurveType.BezierChain,
    keyed: curve.keys.map(key => ({
      input: key.time,
      leftValue: key.value,
      rightValue: key.value,
      leftSlope: key.left,
      rightSlope: key.right
    }))
  }
}

/** The curve's value at `time`, the number the running effect computes. */
export const sampleParticleGraphCurve = (curve: ParticleGraphCurve, time: number): number =>
  sampleParticleCurve(shapeOf(curve), time)

/** Values at every one of `times`. */
export function sampleParticleGraphCurveAt(
  curve: ParticleGraphCurve,
  times: readonly number[]
): number[] {
  const shape = shapeOf(curve)
  return times.map(time => sampleParticleCurve(shape, time))
}

/** The curve with other values, times and slopes on its keys, such as while one is dragged. */
export const withParticleGraphKeys = (
  curve: ParticleGraphCurve,
  keys: readonly ParticleGraphKey[]
): ParticleGraphCurve =>
  curve.type === 'bezier'
    ? { ...curve, keys }
    : {
        ...curve,
        keys: evenKeys(
          curve.type,
          keys.map(key => key.value),
          curve.outer
        )
      }

/**
 * Change how the keys connect. Bezier keeps the exact shape. The others space
 * keys evenly, so keys placed freely are sampled again.
 */
export function retypeParticleGraphCurve(
  curve: ParticleGraphCurve,
  type: ParticleGraphCurveType
): ParticleGraphCurve {
  if (curve.type === type) return curve
  if (type === 'bezier') return { type, keys: curve.keys }
  const last = curve.keys.length - 1
  const values = curve.keys.map((key, index) =>
    near(key.time, index / last) ? key.value : n(sampleParticleGraphCurve(curve, index / last))
  )
  if (type === 'linear') return { type, keys: evenKeys(type, values) }
  // Outer nodes that continue the end segments, so the ends stay straight.
  const outer = [2 * values[0]! - values[1]!, 2 * values.at(-1)! - values.at(-2)!] as const
  return { type, outer, keys: evenKeys(type, values, outer) }
}

/** Whether a key can only move up and down. */
export function particleGraphKeyFixed(curve: ParticleGraphCurve, index: number): boolean {
  if (curve.type !== 'bezier') return true
  const { time } = curve.keys[index]!
  return isEnd(curve, index) && (near(time, 0) || near(time, 1))
}

function changeKey(
  curve: ParticleGraphCurve,
  index: number,
  patch: Partial<ParticleGraphKey>
): ParticleGraphCurve {
  const keys = curve.keys.map((key, at) => (at === index ? { ...key, ...patch } : key))
  if (curve.type === 'bezier') return { ...curve, keys }
  const values = keys.map(key => key.value)
  return { ...curve, keys: evenKeys(curve.type, values, curve.outer) }
}

/** Move a key. It keeps its place between its neighbours. */
export function moveParticleGraphKey(
  curve: ParticleGraphCurve,
  index: number,
  to: { time?: number; value?: number }
): ParticleGraphCurve {
  const key = curve.keys[index]
  if (!key) return curve
  let time = key.time
  if (to.time !== undefined && !particleGraphKeyFixed(curve, index)) {
    const gap = 0.001
    const previous = curve.keys[index - 1]?.time ?? -gap
    const next = curve.keys[index + 1]?.time ?? 1 + gap
    // Imported chains can be tighter than the editor's usual drag spacing.
    const candidate =
      previous + gap <= next - gap
        ? Math.min(next - gap, Math.max(previous + gap, to.time))
        : to.time
    if (candidate > previous && candidate < next && candidate >= 0 && candidate <= 1)
      time = candidate
  }
  return changeKey(curve, index, { time, value: to.value ?? key.value })
}

/** Turn a handle, or both when they are `linked`. */
export function setParticleGraphSlope(
  curve: ParticleGraphCurve,
  index: number,
  side: 'left' | 'right',
  slope: number,
  linked: boolean
): ParticleGraphCurve {
  if (curve.type !== 'bezier') return curve
  return changeKey(curve, index, linked ? { left: slope, right: slope } : { [side]: slope })
}

export const particleGraphKeyLinked = (key: ParticleGraphKey) => near(key.left, key.right)

/** Join both handles at their average. */
export function linkParticleGraphKey(curve: ParticleGraphCurve, index: number): ParticleGraphCurve {
  const key = curve.keys[index]
  if (!key) return curve
  const middle = (key.left + key.right) / 2
  return changeKey(curve, index, { left: middle, right: middle })
}

/** Add a key on the curve without changing its shape, which makes it bezier. */
export function addParticleGraphKey(curve: ParticleGraphCurve, time: number): ParticleGraphCurve {
  const at = Math.max(0, Math.min(1, time))
  if (curve.keys.some(key => Math.abs(key.time - at) < 0.005)) return curve
  const bezier = retypeParticleGraphCurve(curve, 'bezier')
  const step = 1e-4
  const slope =
    (sampleParticleGraphCurve(bezier, at + step) - sampleParticleGraphCurve(bezier, at - step)) /
    (step * 2)
  const round = (value: number) => Number(value.toFixed(4))
  const added = {
    time: at,
    value: round(sampleParticleGraphCurve(bezier, at)),
    left: round(slope),
    right: round(slope)
  }
  const keys = [...bezier.keys, added]
  return { type: 'bezier', keys: keys.sort((left, right) => left.time - right.time) }
}

/** Remove a key; a curve keeps at least two. The others stay where they are. */
export function removeParticleGraphKey(
  curve: ParticleGraphCurve,
  index: number
): ParticleGraphCurve {
  if (curve.keys.length <= 2 || isEnd(curve, index)) return curve
  const bezier = retypeParticleGraphCurve(curve, 'bezier')
  return { type: 'bezier', keys: bezier.keys.filter((_, at) => at !== index) }
}

/** A straight ramp as a curve, for the first edit that bends it. */
const particleRampCurve = (from: number, to: number): ParticleGraphCurve => ({
  type: 'linear',
  keys: evenKeys('linear', [from, to])
})

/** A plain `1` would move to the front of the object, before `0.5`. */
function nodeKey(time: number): string {
  const text = String(time)
  return text.includes('.') || text.includes('e') ? text : `${text}.0`
}

/** The `type` and `nodes` to author. */
export function writeParticleGraphCurve(curve: ParticleGraphCurve):
  | { type: string; nodes: Json }
  | {
      type: string
      nodes: number[]
    } {
  const values = curve.keys.map(key => n(key.value))
  if (curve.type === 'linear') return { type: 'linear', nodes: values }
  if (curve.type === 'smooth')
    return { type: 'catmull_rom', nodes: [n(curve.outer![0]), ...values, n(curve.outer![1])] }
  const [first, last] = [curve.keys[0]!, curve.keys.at(-1)!]
  if (curve.keys.length === 2 && near(first.time, 0) && near(last.time, 1))
    return {
      type: 'bezier',
      nodes: [
        values[0]!,
        n(first.value + first.right / 3),
        n(last.value - last.left / 3),
        values[1]!
      ]
    }
  const nodes: Json = {}
  for (const [index, key] of curve.keys.entries())
    nodes[nodeKey(key.time)] = {
      value: values[index],
      ...(particleGraphKeyLinked(key)
        ? { slope: n(key.right) }
        : { left_slope: n(key.left), right_slope: n(key.right) })
    }
  return { type: 'bezier_chain', nodes }
}

/** What the graph editor can shape: a field that changes over life, or a curve on its own. */
type ParticleCurveTarget = {
  id: string
  label: string
  /** The fields that take this value. Empty for a curve that only formulas read. */
  pointers: readonly string[]
  /** The curve that draws the change, or `null` while it is a straight ramp. */
  curve: string | null
  value: Extract<ParticleValue, { kind: 'life' }> | null
  /** The variable the value is read through, when the fields name one. */
  via: string | null
  /** The curve runs from birth to death. Others follow an input of their own. */
  overLife: boolean
}

const AXES: Record<string, readonly string[]> = { Size: ['W', 'H'] }

/** Everything in an effect with a shape over time, in the order of its components. */
export function particleCurveTargets(source: Source): ParticleCurveTarget[] {
  const context = particleValueContext(source)
  const targets: ParticleCurveTarget[] = []
  const visit = (value: unknown, pointer: string) => {
    if (!value || typeof value !== 'object') return
    const children = Object.entries(value).map(([key, child]) => {
      const at = childPointer(pointer, key)
      const field = particleField(at)
      // The gradient's input is drawn as the Color lane.
      const read =
        field.reads === 'frame' && !field.condition && key !== 'interpolant'
          ? readParticleValue(child, context)
          : null
      const life = read?.value.kind === 'life' ? read.value : null
      if (!life) visit(child, at)
      return { key, at, field, read: life, via: read?.via ?? null }
    })
    const vector = Array.isArray(value)
    for (const { key, at, field, read, via } of children) {
      if (!read) continue
      const same = children.filter(
        other => vector && other.read && JSON.stringify(other.read) === JSON.stringify(read)
      )
      if (same.length > 1 && same[0]!.at !== at) continue
      const pointers = same.length > 1 ? same.map(entry => entry.at) : [at]
      const axis = (AXES[field.label] ?? ['X', 'Y', 'Z'])[Number(key)]
      targets.push({
        id: at,
        label:
          vector && pointers.length < value.length && axis ? `${field.label} ${axis}` : field.label,
        pointers,
        curve: read.curve,
        value: read,
        via,
        overLife: true
      })
    }
  }
  visit(valueAtPointer(source, COMPONENTS), COMPONENTS)
  for (const [key, raw] of Object.entries((valueAtPointer(source, CURVES) ?? {}) as object))
    if (!targets.some(target => target.curve === key))
      targets.push({
        id: childPointer(CURVES, key),
        label: particleCurveName(key),
        pointers: [],
        curve: key,
        value: null,
        via: null,
        overLife: particleCurveFollowsLife(raw)
      })
  return targets
}

/** The curve a target shows, or `null` when its nodes cannot be drawn as keys. */
export function particleTargetCurve(
  source: Source,
  target: ParticleCurveTarget
): ParticleGraphCurve | null {
  if (target.curve)
    return readParticleGraphCurve(valueAtPointer(source, childPointer(CURVES, target.curve)))
  return target.value ? particleRampCurve(target.value.from, target.value.to) : null
}

/** How many other values follow the same curve and change with it. */
export const particleTargetSharedWith = (source: Source, target: ParticleCurveTarget): number =>
  target.curve ? particleCurveReaders(source, target.curve) - target.pointers.length : 0

/**
 * Write a shape into a target. Only nodes that differ are touched. A straight
 * ramp gets a curve of its own the first time it bends.
 */
export function particleTargetCurveEdit(
  source: Source,
  target: ParticleCurveTarget,
  next: ParticleGraphCurve
): ParticleEffectEdit {
  const written = writeParticleGraphCurve(next)
  if (!target.curve) {
    const name = target.label.toLowerCase().replace(/\W+/g, '_')
    const key = freeParticleCurveKey(source, `variable.${name}`)
    return {
      kind: 'batch',
      edits: [
        {
          kind: 'set',
          pointer: childPointer(CURVES, key),
          value: { type: written.type, input: PARTICLE_LIFE_SHARE, nodes: written.nodes }
        },
        ...target.pointers.map(pointer =>
          particleValueEdit(
            source,
            pointer,
            particleField(pointer),
            { value: target.value!, via: target.via },
            { ...target.value!, curve: key }
          )
        )
      ]
    }
  }
  const pointer = childPointer(CURVES, target.curve)
  const raw = valueAtPointer(source, pointer) as Json
  const edits: ParticleEffectEdit[] = []
  const before = readParticleGraphCurve(raw)
  const previous = before && writeParticleGraphCurve(before)
  // Compare with the file: a chain of two keys is written back as a plain bezier.
  const authoredType = curveType(raw.type)
  const retyped = authoredType !== curveType(written.type)
  if (retyped) {
    edits.push({ kind: 'set', pointer: `${pointer}/type`, value: written.type })
    // The game ignores a chain's range, so the input takes it over, or it goes with the chain.
    const range = raw.horizontal_range
    const wasChain = authoredType === CurveType.BezierChain
    if ((wasChain || written.type === 'bezier_chain') && range !== undefined) {
      if (!wasChain && Number(range) !== 1)
        edits.push({
          kind: 'set',
          pointer: `${pointer}/input`,
          value: `(${String(raw.input ?? 'v.particle_age')}) / (${String(range)})`
        })
      edits.push({ kind: 'unset', pointer: `${pointer}/horizontal_range` })
    }
  }
  const nodes = raw.nodes as unknown
  if (retyped || !sameKeys(nodes, written.nodes))
    edits.push({ kind: 'set', pointer: `${pointer}/nodes`, value: written.nodes })
  else
    for (const [key, node] of Object.entries(written.nodes)) {
      const was = (previous!.nodes as Json)[key]
      if (JSON.stringify(was) === JSON.stringify(node)) continue
      const stamp = authoredKey(nodes as object, key)!
      const at = childPointer(`${pointer}/nodes`, stamp)
      const authored = (nodes as Json)[stamp]
      // An array node can be written as `{ "value": 1 }`; keep how it is written.
      const wrapped = Array.isArray(nodes) && authored !== null && typeof authored === 'object'
      edits.push({ kind: 'set', pointer: wrapped ? `${at}/value` : at, value: node })
    }
  return edits.length === 1 ? edits[0]! : { kind: 'batch', edits }
}

/** `0.50` in the file is the key `0.5`. */
const authoredKey = (nodes: object, key: string) =>
  Object.keys(nodes).find(authored => Number(authored) === Number(key))

function sameKeys(nodes: unknown, written: object): boolean {
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes) !== Array.isArray(written))
    return false
  const keys = Object.keys(written)
  return (
    Object.keys(nodes).length === keys.length &&
    keys.every(key => authoredKey(nodes, key) !== undefined)
  )
}
