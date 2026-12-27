/**
 * Variables Bedrock assigns on every emitter or particle. They never need a
 * preview placeholder because the runtime always provides them.
 */
export const PARTICLE_BUILTIN_VARIABLES: ReadonlySet<string> = new Set([
  'emitter_age',
  'emitter_lifetime',
  'emitter_random_1',
  'emitter_random_2',
  'emitter_random_3',
  'emitter_random_4',
  'particle_age',
  'particle_lifetime',
  'particle_random_1',
  'particle_random_2',
  'particle_random_3',
  'particle_random_4'
])

type ParticleVariableUsage = {
  /** Lower-case name without the `variable.`/`v.` prefix. */
  name: string
  /** Number of expressions that read the variable. */
  reads: number
}

type ParticleVariableReport = {
  /** Read but never assigned by the effect: Minecraft expects the host to set them. */
  external: ParticleVariableUsage[]
  /** Assigned by initialization, events or curves inside the effect. */
  internal: string[]
  /** `query.*` values it reads from what it is attached to. */
  queries: ParticleVariableUsage[]
}

const VARIABLE_PATTERN = /\b(?:variable|v)\.([a-z_][a-z0-9_]*)/gi
/** Queries the emitter answers itself, or that take arguments, need no stand-in. */
const QUERY_PATTERN = /\b(?:query|q)\.([a-z_][a-z0-9_]*)(\s*\()?/gi
const RUNTIME_QUERIES: ReadonlySet<string> = new Set([
  'life_time',
  'anim_time',
  'delta_time',
  'frame_alpha',
  'effect_particle_count'
])
const ASSIGNMENT_PATTERN = /\b(?:variable|v)\.([a-z_][a-z0-9_]*)\s*=(?!=)/gi

function collectStrings(value: unknown, into: string[]) {
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, into)
  else if (value && typeof value === 'object')
    for (const entry of Object.values(value)) collectStrings(entry, into)
}

/**
 * Find the `variable.*` values an effect reads without defining. Snowstorm
 * calls these placeholders: an entity or script supplies them in game, so the
 * preview needs a stand-in value to look right.
 */
export function particleVariableReport(
  source: Record<string, unknown> | null | undefined
): ParticleVariableReport {
  const effect = source?.particle_effect
  if (!effect || typeof effect !== 'object') return { external: [], internal: [], queries: [] }
  const record = effect as Record<string, unknown>
  const assigned = new Set<string>()
  const curves = record.curves
  if (curves && typeof curves === 'object' && !Array.isArray(curves)) {
    for (const key of Object.keys(curves)) {
      const match = /^(?:variable|v)\.([a-z_][a-z0-9_]*)$/i.exec(key)
      if (match) assigned.add(match[1]!.toLowerCase())
    }
  }
  const expressions: string[] = []
  collectStrings(record.components, expressions)
  collectStrings(record.curves, expressions)
  collectStrings(record.events, expressions)
  const reads = new Map<string, number>()
  const queries = new Map<string, number>()
  for (const expression of expressions) {
    for (const match of expression.matchAll(ASSIGNMENT_PATTERN))
      assigned.add(match[1]!.toLowerCase())
    const seen = new Set<string>()
    for (const match of expression.matchAll(VARIABLE_PATTERN)) seen.add(match[1]!.toLowerCase())
    for (const name of seen) reads.set(name, (reads.get(name) ?? 0) + 1)
    const asked = new Set<string>()
    for (const match of expression.matchAll(QUERY_PATTERN))
      if (!match[2] && !RUNTIME_QUERIES.has(match[1]!.toLowerCase()))
        asked.add(match[1]!.toLowerCase())
    for (const name of asked) queries.set(name, (queries.get(name) ?? 0) + 1)
  }
  const external = [...reads].filter(
    ([name]) => !assigned.has(name) && !PARTICLE_BUILTIN_VARIABLES.has(name)
  )
  return {
    external: usages(external),
    internal: [...assigned].sort(),
    queries: usages([...queries])
  }
}

const usages = (entries: [string, number][]): ParticleVariableUsage[] =>
  entries
    .map(([name, reads]) => ({ name, reads }))
    .sort((left, right) => left.name.localeCompare(right.name))

/** Normalize a typed variable name to the key used by preview settings. */
export function normalizeParticleVariableName(input: string): string | null {
  const name = input
    .trim()
    .replace(/^(?:variable|v)\./i, '')
    .toLowerCase()
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : null
}
