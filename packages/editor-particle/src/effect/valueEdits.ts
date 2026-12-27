import { childPointer, uniqueKey, valueAtPointer } from '@salpland/json-source'
import type { ParticleEffectEdit } from './effectEdits'
import type { ParticleField } from './fields'
import {
  freeParticleRandomSlots,
  particleCurveName,
  type ParticleRandomSlot,
  type ParticleReadValue,
  type ParticleValue
} from './values'

/** The parsed effect an edit is planned against, with versioned Molang unwrapped. */
type Source = Record<string, unknown> | null | undefined

const CURVES = '/particle_effect/curves'

/**
 * The random source for a new range. The game asks for a per-frame value again
 * and again, so there it has to be one of the four numbers a particle keeps.
 * `shared` says all four are taken and the value will vary with another field.
 */
export function particleRandomSlot(
  source: Source,
  field: ParticleField
): { slot: ParticleRandomSlot; shared: boolean } {
  if (field.reads !== 'frame') return { slot: null, shared: false }
  const free = freeParticleRandomSlots(JSON.stringify(source ?? ''))
  return { slot: free[0] ?? 1, shared: !free.length }
}

/**
 * The edit that writes `next` into a field. `read` is what the field held: a
 * value read through a variable moves into the field itself, and changing the
 * ends of a curve changes the curve, or a copy when other fields use it too.
 */
export function particleValueEdit(
  source: Source,
  pointer: string,
  field: ParticleField,
  read: ParticleReadValue | null,
  next: ParticleValue
): ParticleEffectEdit {
  // A birth script's `math.random` is stable; written into a per-frame field it would flicker.
  if (read?.via && next.kind === 'random' && next.slot === null)
    next = { ...next, slot: particleRandomSlot(source, field).slot }
  if (read?.via && next.kind === 'life' && next.vary?.slot === null)
    next = { ...next, vary: { ...next.vary, slot: particleRandomSlot(source, field).slot } }
  const write: ParticleEffectEdit = { kind: 'value', pointer, value: next }
  const previous = read?.value
  if (next.kind !== 'life' || !next.curve || previous?.kind !== 'life') return write
  if (previous.curve !== next.curve || (previous.from === next.from && previous.to === next.to))
    return write

  const curve = valueAtPointer(source, childPointer(CURVES, next.curve))
  const shared = particleCurveReaders(source, next.curve, pointer) > 0
  const key = shared ? freeParticleCurveKey(source, next.curve) : next.curve
  const edits: ParticleEffectEdit[] = []
  if (shared) edits.push({ kind: 'set', pointer: childPointer(CURVES, key), value: curve })
  const [first, last] = curveEnds(curve)
  if (previous.from !== next.from)
    edits.push({ kind: 'set', pointer: `${childPointer(CURVES, key)}/${first}`, value: next.from })
  if (previous.to !== next.to)
    edits.push({ kind: 'set', pointer: `${childPointer(CURVES, key)}/${last}`, value: next.to })
  if (shared || read?.via) edits.push({ kind: 'value', pointer, value: { ...next, curve: key } })
  return edits.length === 1 ? edits[0]! : { kind: 'batch', edits }
}

/** Where a curve keeps its value at birth and at death, relative to the curve. */
function curveEnds(curve: unknown): [string, string] {
  const { type, nodes } = curve as { type?: unknown; nodes: unknown }
  if (Array.isArray(nodes)) {
    const end = (index: number) =>
      `nodes/${index}${nodes[index] && typeof nodes[index] === 'object' ? '/value' : ''}`
    // The outer catmull_rom nodes only steer the curve; it starts at the second.
    return /^catmull.rom$/i.test(String(type)) && nodes.length > 3
      ? [end(1), end(nodes.length - 2)]
      : [end(0), end(nodes.length - 1)]
  }
  const keys = Object.keys(nodes as object)
    .filter(key => Number.isFinite(Number(key)))
    .sort((left, right) => Number(left) - Number(right))
  // A node can arrive at one value and leave from another; the curve starts by leaving.
  const at = (key: string, side: 'left_value' | 'right_value') => {
    const node = (nodes as Record<string, unknown>)[key]
    if (!node || typeof node !== 'object') return childPointer('nodes', key)
    return `${childPointer('nodes', key)}/${side in node ? side : 'value'}`
  }
  return [at(keys[0]!, 'right_value'), at(keys.at(-1)!, 'left_value')]
}

/** How many other expressions read a curve. */
export function particleCurveReaders(source: Source, key: string, except?: string): number {
  const name = particleCurveName(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`\\b(?:v|variable)\\.${name}(?![\\w.])`, 'i')
  let count = 0
  const visit = (value: unknown, pointer: string) => {
    if (typeof value === 'string') {
      if (pointer !== except && pattern.test(value)) count++
    } else if (value && typeof value === 'object')
      for (const [child, entry] of Object.entries(value)) visit(entry, childPointer(pointer, child))
  }
  visit(source, '')
  return count
}

/** A key for a new curve. A name that scripts use counts as taken: the curve would replace it. */
export function freeParticleCurveKey(source: Source, key: string): string {
  const name = (entry: string) => particleCurveName(entry).toLowerCase()
  const curves = Object.keys((valueAtPointer(source, CURVES) ?? {}) as object).map(name)
  return uniqueKey(
    key,
    candidate => curves.includes(name(candidate)) || particleCurveReaders(source, candidate) > 0,
    attempt => `_${attempt + 1}`
  )
}
