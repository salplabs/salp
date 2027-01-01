import {
  particleAge,
  particleLifetime,
  particleRandom,
  readParticleCurveShape,
  sampleParticleCurve,
  type ParticleCurveShape
} from '@salplabs/particle-renderer/core'
import type { ParticleFieldReads } from './fields'

/**
 * One editable value. Every numeric particle property is authored as a number
 * or Molang; the studio recognizes the common shapes and shows them visually.
 * Recognition only affects display: the text changes when the value is edited.
 */
export type ParticleValue =
  | { kind: 'fixed'; value: number }
  | { kind: 'random'; min: number; max: number; slot: ParticleRandomSlot }
  | {
      kind: 'life'
      from: number
      to: number
      /** Key of the curve drawing the change, or `null` for a straight ramp. */
      curve: string | null
      /** Share of the strength that differs per particle: 0.3 scales by 0.7–1. */
      vary: { amount: number; slot: ParticleRandomSlot } | null
    }
  | { kind: 'molang'; source: string }

/** `math.random` (a new number at every read), or a stable `v.particle_random_N`. */
type RandomOrdinal = (typeof particleRandom)[number]['ordinal']
export type ParticleRandomSlot = null | RandomOrdinal
export type ParticleValueKind = ParticleValue['kind']

export const PARTICLE_VALUE_KINDS: readonly ParticleValueKind[] = [
  'fixed',
  'random',
  'life',
  'molang'
]

export type ParticleReadValue = {
  value: ParticleValue
  /** The variable the value was read through, when the field names one. */
  via: string | null
}

type Json = Record<string, unknown>
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}

/** Where a variable is set, which decides what its expression can mean. */
type Assignment = {
  source: string
  when: 'birth' | 'particleFrame' | 'emitter' | 'emitterUpdate'
  order: number
}

/** What an effect's expressions can refer to. Built once per document. */
type ParticleValueContext = {
  /** Steady particles spawn only after the emitter has run its update. */
  readonly steady: boolean
  /** Variables with exactly one assignment in the file. */
  readonly variables: ReadonlyMap<string, Assignment>
  /** Curves over a particle's life whose nodes are plain numbers. */
  readonly curves: ReadonlyMap<string, { key: string; shape: ParticleCurveShape }>
}

const EMPTY_PARTICLE_VALUE_CONTEXT: ParticleValueContext = {
  steady: true,
  variables: new Map(),
  curves: new Map()
}

const SCRIPTS: ReadonlyArray<[string, string, Assignment['when']]> = [
  ['emitter_initialization', 'creation_expression', 'emitter'],
  ['emitter_initialization', 'per_update_expression', 'emitterUpdate'],
  ['particle_initialization', 'creation_expression', 'birth'],
  ['particle_initialization', 'per_update_expression', 'particleFrame'],
  ['particle_initialization', 'per_render_expression', 'particleFrame']
]

/** Drop floating point noise from arithmetic on authored literals. */
export function roundParticleNumber(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(6)) : 0
}

/** The variable name of a curve key (`variable.size` → `size`). */
export function particleCurveName(key: string): string {
  return key.replace(/^(?:v|variable)\./i, '')
}

/** `source` is the parsed particle JSON with versioned Molang already unwrapped. */
export function particleValueContext(source: unknown): ParticleValueContext {
  const effect = object(object(source).particle_effect)
  const components = object(effect.components)
  const assigned = new Map<string, Assignment | null>()
  const assign = (name: string, assignment: Assignment) =>
    assigned.set(name, assigned.has(name) ? null : assignment)
  let order = 0
  for (const [component, key, when] of SCRIPTS) {
    const script = object(components[`minecraft:${component}`])[key]
    if (typeof script !== 'string') continue
    let depth = 0
    for (const statement of script.split(';')) {
      // Splitting cuts through blocks: only a statement outside of them always runs.
      const inBlock = depth > 0
      depth += statement.split('{').length - statement.split('}').length
      const match =
        !inBlock && /^\s*(?:v|variable)\.([a-z_][\w.]*)\s*=(?!=)([^]*)$/i.exec(statement)
      if (match) assign(match[1]!.toLowerCase(), { source: match[2]!.trim(), when, order: order++ })
      else
        // An assignment nested in a loop or a branch: the variable is no longer a single value.
        for (const nested of statement.matchAll(/(?:\bv|\bvariable)\.([a-z_][\w.]*)\s*=(?!=)/gi))
          assigned.set(nested[1]!.toLowerCase(), null)
    }
  }
  // Event scripts run at moments the file cannot show, so what they set is unknown here.
  const visit = (value: unknown) => {
    if (typeof value === 'string')
      for (const match of value.matchAll(/(?:\bv|\bvariable)\.([a-z_][\w.]*)\s*=(?!=)/gi))
        assigned.set(match[1]!.toLowerCase(), null)
    else if (value && typeof value === 'object') Object.values(value).forEach(visit)
  }
  visit(effect.events)
  const variables = new Map<string, Assignment>()
  for (const [name, assignment] of assigned) if (assignment) variables.set(name, assignment)

  const curves = new Map<string, { key: string; shape: ParticleCurveShape }>()
  const steady = !(
    'minecraft:emitter_rate_instant' in components || 'minecraft:emitter_rate_manual' in components
  )
  const context = { variables, curves, steady }
  for (const [key, raw] of Object.entries(object(effect.curves))) {
    const name = particleCurveName(key).toLowerCase()
    const shape = readParticleCurveShape(raw)
    // A curve shadows a script variable of the same name.
    variables.delete(name)
    if (shape && particleCurveFollowsLife(raw)) curves.set(name, { key, shape })
  }
  return context
}

/** The curve's input runs from 0 at birth to 1 at death. */
export function particleCurveFollowsLife(raw: unknown): boolean {
  const curve = object(raw)
  const input = typeof curve.input === 'number' ? String(curve.input) : curve.input
  if (typeof input !== 'string') return false
  // The game ignores the range for a chain, whose nodes carry their own inputs.
  const range = /^bezier_chain$/i.test(String(curve.type)) ? 1 : (curve.horizontal_range ?? 1)
  const normalized = Number(range)
  const terms = parseTerms(
    normalized === 1 ? input : `(${input}) / (${String(range)})`,
    EMPTY_PARTICLE_VALUE_CONTEXT
  )
  return !!terms && near(terms.t, 1) && only(terms, 't')
}

/**
 * Recognize an authored value. `null` when the property holds neither a number
 * nor Molang. Anything not understood completely comes back as Molang.
 */
export function readParticleValue(
  authored: unknown,
  context: ParticleValueContext = EMPTY_PARTICLE_VALUE_CONTEXT,
  reads: ParticleFieldReads = 'frame'
): ParticleReadValue | null {
  if (typeof authored === 'number')
    return Number.isFinite(authored)
      ? { value: { kind: 'fixed', value: authored }, via: null }
      : null
  if (typeof authored !== 'string') return null
  const source = authored.trim()
  if (!source) return null
  const terms = parseTerms(source, context, reads)
  const value = terms && valueOfTerms(terms, context)
  if (!value) return { value: { kind: 'molang', source: authored }, via: null }
  return { value, via: terms.via }
}

function valueOfTerms(terms: Terms, context: ParticleValueContext): ParticleValue | null {
  const { c, r, t, tr, k, kr } = terms
  if (terms.a || terms.ar || terms.life) return null
  const n = roundParticleNumber
  const slot = terms.slot ?? null
  if (k || kr) {
    // `curve × strength`; a curve that is also scaled or offset stays Molang.
    if (c || r || t || tr || !near(k + kr, 1) || kr < 0 || k < -EPSILON) return null
    const curve = context.curves.get(terms.curve!)
    if (!curve) return null
    return {
      kind: 'life',
      from: n(sampleParticleCurve(curve.shape, 0)),
      to: n(sampleParticleCurve(curve.shape, 1)),
      curve: curve.key,
      vary: kr ? { amount: n(kr), slot } : null
    }
  }
  // A ramp between equal ends is still a ramp the author can bend.
  if (t || tr || terms.overLife) {
    if (!r && !tr && !terms.zeroVary)
      return { kind: 'life', from: n(c), to: n(c + t), curve: null, vary: null }
    // (from + (to - from) · life) · (1 - amount + amount · random), solved for its parts.
    const from = c + r
    const change = t + tr
    const amount =
      Math.abs(change) > Math.abs(from) ? tr / change : from ? r / from : (terms.zeroVary ?? 0)
    if (
      amount <= 0 ||
      amount > 1 + EPSILON ||
      !near(tr, change * amount) ||
      !near(r, from * amount)
    )
      return null
    return {
      kind: 'life',
      from: n(from),
      to: n(from + change),
      curve: null,
      vary: { amount: n(amount), slot }
    }
  }
  if (r) return { kind: 'random', min: n(c), max: n(c + r), slot }
  // `math.random(2, 2)` is still a random range the author can widen.
  if (terms.slot !== undefined) return { kind: 'random', min: n(c), max: n(c), slot }
  return { kind: 'fixed', value: n(c) }
}

/** How far a particle is through its life, from 0 to 1. */
export const PARTICLE_LIFE_SHARE = `v.${particleAge.name} / v.${particleLifetime.name}`

const ramp = (from: number, to: number, slot: ParticleRandomSlot) =>
  slot === null
    ? `math.random(${roundParticleNumber(from)}, ${roundParticleNumber(to)})`
    : `math.lerp(${roundParticleNumber(from)}, ${roundParticleNumber(to)}, v.${particleRandom[slot - 1]!.name})`

/** The JSON value to author. Reading it back gives the same value. */
export function writeParticleValue(value: ParticleValue): number | string {
  switch (value.kind) {
    case 'fixed':
      return roundParticleNumber(value.value)
    case 'random':
      return ramp(value.min, value.max, value.slot)
    case 'life': {
      const change =
        value.curve ??
        `math.lerp(${roundParticleNumber(value.from)}, ${roundParticleNumber(value.to)}, ${PARTICLE_LIFE_SHARE})`
      return value.vary ? `${change} * ${ramp(1 - value.vary.amount, 1, value.vary.slot)}` : change
    }
    case 'molang':
      return value.source
  }
}

/**
 * Convert to another kind, keeping what it can: fixed 2 becomes random 2–2.
 * Molang has no numbers to keep, so it returns to `fallback`.
 */
export function convertParticleValue(
  value: ParticleValue,
  kind: ParticleValueKind,
  slot: ParticleRandomSlot = null,
  fallback = 0
): ParticleValue {
  if (value.kind === kind) return value
  if (kind === 'molang') return { kind, source: String(writeParticleValue(value)) }
  const [from, to] =
    value.kind === 'fixed'
      ? [value.value, value.value]
      : value.kind === 'random'
        ? [value.min, value.max]
        : value.kind === 'life'
          ? [value.from, value.to]
          : [fallback, fallback]
  if (kind === 'fixed') return { kind, value: from }
  if (kind === 'random') return { kind, min: from, max: to, slot }
  return { kind, from, to, curve: null, vary: null }
}

/** Compact label for summaries: `0.5`, `1–2`, `0.2 → 1`, `from v.size`, `by formula`. */
export function formatParticleValue(read: ParticleReadValue | null, unit = ''): string {
  if (!read) return '—'
  const { value } = read
  const n = (number: number) => String(Number(number.toFixed(3)))
  switch (value.kind) {
    case 'fixed':
      return `${n(value.value)}${unit}`
    case 'random':
      return value.min === value.max
        ? `${n(value.min)}${unit}`
        : `${n(Math.min(value.min, value.max))}–${n(Math.max(value.min, value.max))}${unit}`
    case 'life':
      return `${n(value.from)} → ${n(value.to)}${unit}`
    case 'molang': {
      // Name the driver rather than pretend to summarize an expression.
      const driver = /^\s*(?:v|variable|q|query)\.([a-z_][\w.]*)\s*$/i.exec(value.source)
      return driver ? `from ${driver[0]!.trim()}` : 'by formula'
    }
  }
}

const randomNames = new Map<string, RandomOrdinal>()
for (const slot of particleRandom) {
  randomNames.set(slot.name, slot.ordinal)
  randomNames.set(slot.alias, slot.ordinal)
}
const randomPattern = new RegExp(`(?:${[...randomNames.keys()].join('|')})\\b`, 'gi')

/** Random slots no expression in the effect reads yet, lowest first. */
export function freeParticleRandomSlots(text: string): RandomOrdinal[] {
  const used = new Set(
    (text.match(randomPattern) ?? []).map(name => randomNames.get(name.toLowerCase()))
  )
  return particleRandom.flatMap(slot => (used.has(slot.ordinal) ? [] : slot.ordinal))
}

export function particleRandomUses(text: string, slot: RandomOrdinal) {
  return (text.match(randomPattern) ?? []).filter(
    name => randomNames.get(name.toLowerCase()) === slot
  ).length
}

const EPSILON = 1e-6
const near = (left: number, right: number) => Math.abs(left - right) < 1e-5

/**
 * A sum of the few products a structured value can consist of: a constant,
 * a random, the share of life, a curve, and random × either of the last two.
 * `a` is the age before it is divided by the lifetime (`life`).
 */
type Terms = {
  c: number
  r: number
  a: number
  ar: number
  t: number
  tr: number
  k: number
  kr: number
  life: number
  /** The one random source, once used. */
  slot: ParticleRandomSlot | undefined
  /** The one curve, once used, by lower-case name. */
  curve: string | undefined
  /** The share of life was used, even where it changes nothing yet. */
  overLife: boolean
  /** A zero ramp erases the factor that would otherwise give the variation. */
  zeroVary?: number
  via: string | null
}

const COEFFICIENTS = ['c', 'r', 'a', 'ar', 't', 'tr', 'k', 'kr', 'life'] as const
type Coefficient = (typeof COEFFICIENTS)[number]

const terms = (partial: Partial<Terms>): Terms => ({
  c: 0,
  r: 0,
  a: 0,
  ar: 0,
  t: 0,
  tr: 0,
  k: 0,
  kr: 0,
  life: 0,
  slot: undefined,
  curve: undefined,
  overLife: false,
  via: null,
  ...partial
})

const only = (value: Terms, ...allowed: Coefficient[]) =>
  COEFFICIENTS.every(key => allowed.includes(key) || !value[key])
const isConstant = (value: Terms) => only(value, 'c') && value.slot === undefined

/** The shared random source and curve of two operands, or `null` when they differ. */
function sources(
  left: Terms,
  right: Terms
): Pick<Terms, 'slot' | 'curve' | 'overLife' | 'via'> | null {
  if (left.slot !== undefined && right.slot !== undefined) {
    // Two `math.random` calls are two different numbers.
    if (left.slot === null || left.slot !== right.slot) return null
  }
  if (left.curve && right.curve && left.curve !== right.curve) return null
  return {
    slot: left.slot === undefined ? right.slot : left.slot,
    curve: left.curve ?? right.curve,
    overLife: left.overLife || right.overLife,
    via: left.via ?? right.via
  }
}

function add(left: Terms, right: Terms, sign: 1 | -1): Terms | null {
  const shared = sources(left, right)
  if (!shared) return null
  const result = terms(shared)
  for (const key of COEFFICIENTS) result[key] = left[key] + sign * right[key]
  return result
}

function scale(value: Terms, factor: number, scalar?: Terms): Terms {
  const result = {
    ...value,
    via: value.via ?? scalar?.via ?? null,
    overLife: value.overLife || !!scalar?.overLife
  }
  if (scalar?.overLife && factor === 0 && only(value, 'c', 'r') && near(value.c + value.r, 1))
    result.zeroVary = value.r
  for (const key of COEFFICIENTS) result[key] *= factor
  return result
}

const PRODUCTS: ReadonlyArray<[Coefficient, Coefficient]> = [
  ['a', 'ar'],
  ['t', 'tr'],
  ['k', 'kr']
]

function multiply(left: Terms, right: Terms): Terms | null {
  if (isConstant(left)) return scale(right, left.c, left)
  if (isConstant(right)) return scale(left, right.c, right)
  const random = only(left, 'c', 'r') ? left : only(right, 'c', 'r') ? right : null
  if (!random) return null
  const other = random === left ? right : left
  // random × random is not a plain range.
  if (other.slot !== undefined || other.life) return null
  const shared = sources(left, right)!
  const result = terms({ ...shared, c: other.c * random.c, r: other.c * random.r })
  for (const [plain, varied] of PRODUCTS) {
    result[plain] = other[plain] * random.c
    result[varied] = other[plain] * random.r
  }
  return result
}

function divide(left: Terms, right: Terms): Terms | null {
  if (isConstant(right)) return right.c ? scale(left, 1 / right.c, right) : null
  if (right.life && only(right, 'life') && only(left, 'a', 'ar'))
    return {
      ...left,
      overLife: true,
      a: 0,
      ar: 0,
      t: left.a / right.life,
      tr: left.ar / right.life
    }
  return null
}

const TOKEN =
  /\s*(?:(\d+\.?\d*(?:e[-+]?\d+)?f?|\.\d+(?:e[-+]?\d+)?f?)|([a-z_][\w.]*)|([-+*/(),]))/iy

function tokenize(source: string): string[] | null {
  const tokens: string[] = []
  TOKEN.lastIndex = 0
  const text = source.trimEnd().replace(/;$/, '').trimEnd()
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text)
    if (!match) return null
    tokens.push((match[1]?.replace(/f$/i, '') ?? match[2] ?? match[3]!).toLowerCase())
  }
  return tokens
}

function parseTerms(
  source: string,
  context: ParticleValueContext,
  when: Assignment['when'] | ParticleFieldReads = 'frame',
  /** Only earlier statements are visible. This also stops cyclic references. */
  before = Infinity
): Terms | null {
  const tokens = tokenize(source)
  if (!tokens?.length) return null
  let index = 0
  const eat = (token: string) => tokens[index] === token && !!++index

  const sum = (): Terms | null => {
    let left = product()
    while (left) {
      const sign = eat('+') ? 1 : eat('-') ? -1 : 0
      if (!sign) return left
      const right = product()
      left = right && add(left, right, sign)
    }
    return null
  }
  const product = (): Terms | null => {
    let left = unary()
    while (left) {
      const operator = eat('*') ? multiply : eat('/') ? divide : null
      if (!operator) return left
      const right = unary()
      left = right && operator(left, right)
    }
    return null
  }
  const unary = (): Terms | null => {
    if (eat('-')) {
      const value = unary()
      return value && scale(value, -1)
    }
    return eat('+') ? unary() : primary()
  }
  const call = (count: number): Terms[] | null => {
    if (!eat('(')) return null
    const values: Terms[] = []
    do {
      const value = sum()
      if (!value) return null
      values.push(value)
    } while (eat(','))
    return eat(')') && values.length === count ? values : null
  }
  const primary = (): Terms | null => {
    if (eat('(')) {
      const value = sum()
      return value && eat(')') ? value : null
    }
    const token = tokens[index++]
    if (token === undefined) return null
    if (/^[\d.]/.test(token)) return terms({ c: Number(token) })
    if (token === 'math.random' || token === 'math.lerp') {
      const args = call(token === 'math.lerp' ? 3 : 2)
      if (!args) return null
      const [from, to] = args as [Terms, Terms]
      // Per-frame scripts draw a new number each frame; a range would hide the flicker.
      if (
        token === 'math.random' &&
        (when === 'particleFrame' || when === 'emitter' || when === 'emitterUpdate')
      )
        return null
      const amount = token === 'math.lerp' ? args[2]! : terms({ r: 1, slot: null })
      const change = add(to, from, -1)
      const scaled = change && multiply(change, amount)
      return scaled && add(from, scaled, 1)
    }
    const name = /^(?:v|variable)\.(.+)$/.exec(token)?.[1]
    return name ? variable(name) : null
  }
  const variable = (name: string): Terms | null => {
    const aged = when === 'frame' || when === 'particleFrame'
    const perParticle = aged || when === 'birth' || when === 'lifetime'
    const random = randomNames.get(name)
    if (random) return perParticle ? terms({ r: 1, slot: random }) : null
    // At birth the age is always 0, so a formula over it is not a change over life.
    if (name === particleAge.name || name === particleAge.alias)
      return aged ? terms({ a: 1 }) : null
    if (name === particleLifetime.name || name === particleLifetime.alias)
      return aged ? terms({ life: 1 }) : null
    if (context.curves.has(name)) return aged ? terms({ k: 1, curve: name }) : null
    const assignment = context.variables.get(name)
    if (!assignment || assignment.order >= before || when === 'constant') return null
    if (assignment.when === 'particleFrame' && !aged) return null
    if (assignment.when === 'birth' && !aged && when !== 'birth') return null
    // Instant particles can spawn before the emitter's first update.
    if (
      assignment.when === 'emitterUpdate' &&
      when !== 'emitterUpdate' &&
      when !== 'rate' &&
      !(context.steady && perParticle)
    )
      return null
    const value = parseTerms(assignment.source, context, assignment.when, assignment.order)
    return value && { ...value, via: name }
  }

  const result = sum()
  return result && index === tokens.length ? result : null
}
