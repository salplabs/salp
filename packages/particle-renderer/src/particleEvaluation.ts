import { Molang, type MolangProgram, type MolangValue } from '@salpland/molang'

export const SLOT_PARTICLE_AGE = 0
export const SLOT_PARTICLE_LIFETIME = 1
export const SLOT_PARTICLE_RANDOM_1 = 2
export const SLOT_PARTICLE_RANDOM_2 = 3
export const SLOT_PARTICLE_RANDOM_3 = 4
export const SLOT_PARTICLE_RANDOM_4 = 5
export const SLOT_EMITTER_AGE = 6
export const SLOT_EMITTER_LIFETIME = 7
export const SLOT_EMITTER_RANDOM_1 = 8
export const SLOT_EMITTER_RANDOM_2 = 9
export const SLOT_EMITTER_RANDOM_3 = 10
export const SLOT_EMITTER_RANDOM_4 = 11
export const PARTICLE_SLOT_COUNT = 12

/**
 * Shared compile-time slot mapping for built-in Bedrock particle/emitter
 * variables. Reading any of these paths indexes directly into the emitter's
 * flat Float64Array instead of hashing string keys on per-particle objects.
 */
export const PARTICLE_MOLANG_SLOTS: Readonly<Record<string, number>> = {
  'variable.particle_age': SLOT_PARTICLE_AGE,
  'variable.particleage': SLOT_PARTICLE_AGE,
  'variable.particle_lifetime': SLOT_PARTICLE_LIFETIME,
  'variable.particlelifetime': SLOT_PARTICLE_LIFETIME,
  'variable.particle_random_1': SLOT_PARTICLE_RANDOM_1,
  'variable.particlerandom1': SLOT_PARTICLE_RANDOM_1,
  'variable.particle_random_2': SLOT_PARTICLE_RANDOM_2,
  'variable.particlerandom2': SLOT_PARTICLE_RANDOM_2,
  'variable.particle_random_3': SLOT_PARTICLE_RANDOM_3,
  'variable.particlerandom3': SLOT_PARTICLE_RANDOM_3,
  'variable.particle_random_4': SLOT_PARTICLE_RANDOM_4,
  'variable.particlerandom4': SLOT_PARTICLE_RANDOM_4,
  'variable.emitter_age': SLOT_EMITTER_AGE,
  'variable.emitterage': SLOT_EMITTER_AGE,
  'variable.emitter_lifetime': SLOT_EMITTER_LIFETIME,
  'variable.emitterlifetime': SLOT_EMITTER_LIFETIME,
  'variable.emitter_random_1': SLOT_EMITTER_RANDOM_1,
  'variable.emitterrandom1': SLOT_EMITTER_RANDOM_1,
  'variable.emitter_random_2': SLOT_EMITTER_RANDOM_2,
  'variable.emitterrandom2': SLOT_EMITTER_RANDOM_2,
  'variable.emitter_random_3': SLOT_EMITTER_RANDOM_3,
  'variable.emitterrandom3': SLOT_EMITTER_RANDOM_3,
  'variable.emitter_random_4': SLOT_EMITTER_RANDOM_4,
  'variable.emitterrandom4': SLOT_EMITTER_RANDOM_4
}

const SPAWN_CONSTANT_VARIABLES = new Set([
  'particle_random_1',
  'particle_random_2',
  'particle_random_3',
  'particle_random_4',
  'particlerandom1',
  'particlerandom2',
  'particlerandom3',
  'particlerandom4',
  'particle_lifetime',
  'particlelifetime'
])

/**
 * Conservatively checks whether an expression only depends on pure math and
 * immutable per-particle spawn properties (`particle_random_1..4`,
 * `particle_lifetime`), so its result can be computed once per particle.
 */
export function isSpawnConstantExpression(expression: string | number): boolean {
  if (typeof expression === 'number') return true
  if (literalNumber(expression) !== undefined) return true
  const lower = expression.trim().toLowerCase()
  if (lower.length === 0) return true
  if (
    lower.includes('=') ||
    lower.includes('->') ||
    lower.includes('query.') ||
    /\bq\./.test(lower) ||
    lower.includes('context.') ||
    /\bc\./.test(lower) ||
    lower.includes('temp.') ||
    /\bt\./.test(lower) ||
    lower.includes('emitter') ||
    /random\s*\(/.test(lower) ||
    lower.includes('random_integer') ||
    lower.includes('die_roll') ||
    lower.includes('loop(') ||
    lower.includes('for_each(')
  ) {
    return false
  }
  const variableMatches = lower.matchAll(/\b(?:v|variable)\.([a-z0-9_]+)/g)
  for (const match of variableMatches) {
    if (!SPAWN_CONSTANT_VARIABLES.has(match[1]!)) return false
  }
  return true
}

export type CachedExpression = {
  literal?: number
  program?: MolangProgram
  staticValue?: number
  hasAssignments?: boolean
}

// Molang programs use dynamic paths and therefore do not capture an emitter's
// mutable variable object. Sharing this small expression cache lets multiple
// instances of the same document reuse the compiled program rather than
// recompiling it once per effect instance.
export const compiledExpressionCache = new Map<string, CachedExpression>()

export const compiledExpressionCacheLimit = 8192

export function number(value: unknown, fallback = 0): number {
  const result = Number(value)
  return Number.isFinite(result) ? result : fallback
}

export function literalNumber(value: string | number): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  const source = value.trim()
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(source)) return undefined
  const result = Number(source)
  return Number.isFinite(result) ? result : undefined
}

export function objectValue(value: unknown): Record<string, MolangValue> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, MolangValue>)
    : {}
}

export function cloneValue(value: MolangValue): MolangValue {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value && typeof value === 'object') {
    const result: Record<string, MolangValue> = {}
    for (const [key, child] of Object.entries(value)) result[key] = cloneValue(child)
    return result
  }
  return value
}

export function cloneVariables(value: Record<string, MolangValue>): Record<string, MolangValue> {
  // Include inherited values so a particle scope can start as a cheap view of
  // one emitter snapshot and materialize a private copy only when it writes.
  const result: Record<string, MolangValue> = Object.create(null)
  for (const key in value) result[key] = cloneValue(value[key]!)
  return result
}

/** Compile once per source, bounding literals and programs by the same budget. */
export function compileExpression(molang: Molang, expression: string | number): CachedExpression {
  const source = typeof expression === 'number' ? String(expression) : expression.trim()
  const cached = compiledExpressionCache.get(source)
  if (cached) return cached
  const literal = literalNumber(expression)
  let result: CachedExpression
  if (literal !== undefined) {
    result = { literal }
  } else {
    try {
      const program = molang.compile(source)
      result = { program, staticValue: program.staticValue, hasAssignments: program.hasAssignments }
    } catch {
      // Match the executor's safe zero result for malformed authoring expressions.
      result = { literal: 0 }
    }
  }
  if (compiledExpressionCache.size >= compiledExpressionCacheLimit) {
    const oldest = compiledExpressionCache.keys().next().value
    if (typeof oldest === 'string') compiledExpressionCache.delete(oldest)
  }
  compiledExpressionCache.set(source, result)
  return result
}
