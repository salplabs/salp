import type { Molang, MolangProgram, MolangValue } from '@salplabs/molang'
import { SPAWN_CONSTANT_VARIABLES } from './particleSlots'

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
    /\b(?:q|query|c|context|t|temp)\s*\./.test(lower) ||
    lower.includes('emitter') ||
    /random\s*\(/.test(lower) ||
    lower.includes('random_integer') ||
    lower.includes('die_roll') ||
    lower.includes('loop(') ||
    lower.includes('for_each(')
  ) {
    return false
  }
  const variableMatches = lower.matchAll(/\b(?:v|variable)\s*\.\s*([a-z0-9_]+)/g)
  for (const match of variableMatches) {
    if (!SPAWN_CONSTANT_VARIABLES.has(match[1]!)) return false
  }
  return true
}

export type CachedExpression = {
  staticValue?: number
  program?: MolangProgram
  hasAssignments?: boolean
  /**
   * How many numbers each evaluation takes from the emitter's random source.
   * Null when that varies, or when it writes something other particles can read.
   */
  draws?: number | null
}

// Molang programs use dynamic paths and therefore do not capture an emitter's
// mutable variable object. Sharing this small expression cache lets multiple
// instances of the same document reuse the compiled program rather than
// recompiling it once per effect instance.
const compiledExpressionCache = new Map<string, CachedExpression>()

const compiledExpressionCacheLimit = 8192

export function number(value: unknown, fallback = 0): number {
  const result = Number(value)
  return Number.isFinite(result) ? result : fallback
}

function literalNumber(value: string | number): number | undefined {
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

/**
 * How many random numbers to take instead of evaluating an expression whose
 * result nobody needs, or null when it has to run. `keepsWrites` is for a
 * particle that lives on and may read what the expression assigned.
 */
export function skippedDraws(expression: CachedExpression, keepsWrites: boolean): number | null {
  if (expression.staticValue !== undefined) return 0
  if (keepsWrites && expression.hasAssignments) return null
  return expression.draws ?? null
}

/** `skippedDraws` of an expression by its source. */
function countDraws(source: string, hasAssignments: boolean): number | null {
  // Temporary values, structs of the game and the emitter's own variables are shared by all particles.
  if (hasAssignments && /\b(?:t|temp|q|query|c|context)\s*[.[]|emitter/i.test(source)) return null
  let draws = 0
  const rest = source
    .replace(/\b(?:v|variable)\s*\.\s*\w+/gi, '')
    .replace(/\bmath\s*\.\s*random(?:_integer)?\s*\(/gi, () => {
      draws++
      return '('
    })
  if (/random|die_roll/i.test(rest)) return null
  if (draws === 0) return 0
  // Only `math.random` in plain arithmetic always runs, and always draws one number.
  return /[?{&|]|->|\breturn\b|\bloop\b|for_each|\b(?:q|query|c|context)\s*\./i.test(source)
    ? null
    : draws
}

/** Compile once per source, bounding literals and programs by the same budget. */
export function compileExpression(molang: Molang, expression: string | number): CachedExpression {
  const source = typeof expression === 'number' ? String(expression) : expression.trim()
  const cached = compiledExpressionCache.get(source)
  if (cached) return cached
  const literal = literalNumber(expression)
  let result: CachedExpression
  if (literal !== undefined) {
    result = { staticValue: literal }
  } else {
    try {
      const program = molang.compile(source)
      result = {
        program,
        staticValue: program.staticValue,
        hasAssignments: program.hasAssignments,
        draws: countDraws(source, program.hasAssignments)
      }
    } catch {
      // Match the executor's safe zero result for malformed authoring expressions.
      result = { staticValue: 0 }
    }
  }
  if (compiledExpressionCache.size >= compiledExpressionCacheLimit) {
    const oldest = compiledExpressionCache.keys().next().value
    if (typeof oldest === 'string') compiledExpressionCache.delete(oldest)
  }
  compiledExpressionCache.set(source, result)
  return result
}
