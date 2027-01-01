/**
 * Play dock scenarios: the queries an entity's Molang reads, as controls, and
 * presets that set them the way the game would (walking, a baby, hurt). A
 * scenario is preview-only input to the entity runtime; nothing is saved to
 * the entity's files.
 */
import type { ClipScenario, EntityState, ScriptSource } from '@salplabs/model-viewer/core'
import {
  isRecord,
  queryKind,
  scenarioFor,
  type DriveTrack,
  type QueryKind,
  type ScenarioQuery,
  type ScenarioValues
} from '~/workbench/studio/scenario'

export * from '~/workbench/studio/scenario'

/** Queries playback owns, or the runtime answers itself. */
const RUNTIME_QUERIES = new Set([
  'anim_time',
  'delta_time',
  'life_time',
  'all_animations_finished',
  'any_animation_finished'
])

const QUERY_PATTERN = /\b(?:query|q)\.([a-z_][a-z0-9_]*)(\s*\()?/gi

/** Every string in an entity's definition, controllers, render controllers and clips. */
function visitEntityText(state: EntityState, read: (text: string) => void) {
  if (!state.definition) return
  const visit = (value: unknown) => {
    if (typeof value === 'string') read(value)
    else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object')
      for (const [key, entry] of Object.entries(value)) {
        // Keys hold conditions too: `{"walk": "query.is_moving"}` and `{"query.x": …}`.
        visit(key)
        visit(entry)
      }
  }
  visit(state.definition.description)
  visit(state.definition.controllers)
  visit(state.definition.renderControllers ?? {})
  visit(state.clips)
}

/**
 * The queries an entity's definition, controllers, render controllers and
 * clips read, sorted by name. Queries called with arguments are left out:
 * a single value cannot answer them (`unsupportedQueries` lists them).
 */
export function entityQueries(state: EntityState | null): ScenarioQuery[] {
  if (!state) return []
  const names = new Set<string>()
  visitEntityText(state, text => {
    for (const match of text.matchAll(QUERY_PATTERN)) {
      const name = match[1]!.toLowerCase()
      if (!match[2] && !RUNTIME_QUERIES.has(name)) names.add(name)
    }
  })
  return [...names].sort().map(name => ({ name, kind: queryKind(name) }))
}

/** A query a scenario cannot answer, and why. */
type UnsupportedQuery = { name: string; reason: string }

/** What queries with arguments ask about, by name; the first match explains one. */
const UNSUPPORTED_REASONS: readonly [pattern: RegExp, reason: string][] = [
  [/tag/, 'Asks about tags on an item, a block or the entity.'],
  [/item|equipped|armor|slot|hand/, 'Asks about the items the entity holds or wears.'],
  [/block/, 'Asks about blocks in the world.'],
  [/property/, 'Reads an entity property, which behavior files set.'],
  [/bone|locator/, 'Measures a bone or locator of the running model.'],
  [
    /position|rotation|distance|direction|camera|heightmap/,
    'Asks where the entity or camera is in the world.'
  ],
  [/biome|weather|time|moon/, 'Asks about the world around the entity.']
]

/**
 * The queries an entity calls with arguments, sorted by name. Their answer
 * depends on the arguments and on a running game, so the preview reads 0.
 */
export function unsupportedQueries(state: EntityState | null): UnsupportedQuery[] {
  if (!state) return []
  const names = new Set<string>()
  visitEntityText(state, text => {
    for (const match of text.matchAll(QUERY_PATTERN))
      if (match[2]) names.add(match[1]!.toLowerCase())
  })
  return [...names].sort().map(name => ({
    name,
    reason:
      UNSUPPORTED_REASONS.find(([pattern]) => pattern.test(name))?.[1] ??
      'Its answer depends on its arguments and a running game.'
  }))
}

/**
 * A variable the entity uses. `assigned`: its own scripts, controllers or
 * clips set it; otherwise only the game does, so it reads 0 until held.
 */
export type ScenarioVariable = { name: string; kind: QueryKind; assigned: boolean }

const VARIABLE_PATTERN = /\b(?:variable|v)\.([a-z_][a-z0-9_]*)(\s*\.\s*[a-z_])?(\s*=(?!=))?/gi

/** The variables an entity uses, sorted by name; structs (`v.a.b`) are left out. */
export function entityVariables(state: EntityState | null): ScenarioVariable[] {
  if (!state) return []
  const variables = new Map<string, boolean>()
  const add = (name: string, assigned: boolean) =>
    variables.set(name, assigned || (variables.get(name) ?? false))
  visitEntityText(state, text => {
    for (const match of text.matchAll(VARIABLE_PATTERN))
      if (!match[2]) add(match[1]!.toLowerCase(), !!match[3])
  })
  // A controller's `variables` (its own, or a state's) names those it sets without the prefix.
  for (const controller of Object.values(state.definition?.controllers ?? {})) {
    if (!isRecord(controller)) continue
    const states = isRecord(controller.states) ? Object.values(controller.states) : []
    for (const entry of [controller, ...states])
      if (isRecord(entry) && isRecord(entry.variables))
        for (const name of Object.keys(entry.variables))
          add(name.toLowerCase().replace(/^(?:variable|v)\./, ''), true)
  }
  return [...variables]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, assigned]) => ({ name, kind: queryKind(name), assigned }))
}

/**
 * The scenario for the timeline's clips: distances and tracks start with the
 * clip and follow its playhead, so scrubbing to a time shows what playing
 * from the start does. The entity's `scripts` set the variables they read.
 */
export function clipScenarioFor(
  values: ScenarioValues,
  tracks: Record<string, DriveTrack>,
  variables: ScenarioValues,
  scripts?: ScriptSource
): ClipScenario {
  return { queries: now => scenarioFor(values, now, tracks, 0), variables, scripts }
}

/** The scripts that set the variables an entity's clips read, if it has any. */
export function entityScripts(state: EntityState | null): ScriptSource | undefined {
  const description = state?.definition?.description
  return isRecord(description) && isRecord(description.scripts) ? description.scripts : undefined
}
