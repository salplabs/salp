/**
 * Scenarios, as every studio tests with them: preview-only values for what the
 * game would supply, presets that set several at once, values driven over
 * time, and the project's saved scenarios. Nothing here reaches an asset.
 */
import { isNotFound } from '~/files/notFound'
import type { PreviewContextBase } from '~/workbench/preview/previewContext'

export type QueryKind = 'boolean' | 'number'

export type ScenarioQuery = { name: string; kind: QueryKind }

/** Values by query name, without the `query.` prefix. */
export type ScenarioValues = Record<string, number>

/** Yes/no queries by their names; others take numbers. */
export function queryKind(name: string): QueryKind {
  return /^(?:is|has|can|was|blocking)_/.test(name) ? 'boolean' : 'number'
}

type ScenarioPreset = { id: string; label: string; values: ScenarioValues }

export const SCENARIO_PRESETS: readonly ScenarioPreset[] = [
  // Zeros, not nothing: the timeline walks at its own pace while these are unset.
  {
    id: 'rest',
    label: 'Rest',
    values: { modified_move_speed: 0, ground_speed: 0, modified_distance_moved: 0 }
  },
  {
    id: 'walk',
    label: 'Walk',
    values: {
      modified_move_speed: 0.7,
      ground_speed: 3,
      is_moving: 1,
      is_on_ground: 1,
      modified_distance_moved: 1
    }
  },
  {
    id: 'sprint',
    label: 'Sprint',
    values: {
      modified_move_speed: 1,
      ground_speed: 5.6,
      is_moving: 1,
      is_on_ground: 1,
      is_sprinting: 1,
      modified_distance_moved: 1
    }
  },
  { id: 'baby', label: 'Baby', values: { is_baby: 1, is_on_ground: 1 } },
  { id: 'sitting', label: 'Sitting', values: { is_sitting: 1, is_on_ground: 1 } },
  { id: 'tamed', label: 'Tamed', values: { is_tamed: 1, is_on_ground: 1 } },
  { id: 'hurt', label: 'Hurt', values: { hurt_time: 1, is_on_ground: 1 } },
  { id: 'fire', label: 'On fire', values: { is_on_fire: 1, is_on_ground: 1 } },
  { id: 'water', label: 'Underwater', values: { is_in_water: 1, is_swimming: 1 } }
]

/** A query's value over time: `[seconds, value]` keys, linear between them, looping. */
export type DriveTrack = [number, number][]

/**
 * What a living entity answers before a scenario says otherwise: it is alive,
 * stands on the ground and has full health, as a freshly spawned mob does. A
 * controller waiting on `query.is_alive` leaves its first state, as in game.
 */
const LIVING_QUERIES: Readonly<ScenarioValues> = {
  is_alive: 1,
  is_on_ground: 1,
  health: 20,
  max_health: 20
}

/** The value a scenario gives a query: its own, else a living entity's, else 0. */
export function queryValue(values: ScenarioValues, name: string): number {
  return values[name] ?? LIVING_QUERIES[name] ?? 0
}

/** Queries that move with time while the entity walks. */
const DISTANCE_QUERIES = new Set(['modified_distance_moved', 'walk_distance'])

/** Query values as Molang reads them: numbers, or functions read every time. */
type LiveScenario = Record<string, number | (() => number)>

/**
 * The runtime scenario for `values`. Distance queries grow with time at the
 * scenario's speed, so walk cycles that read them advance; `now` is the
 * clock in seconds, and `start` its time when the scenario begins.
 */
export function scenarioFor(
  values: ScenarioValues,
  now: () => number,
  tracks: Record<string, DriveTrack> = {},
  start = now()
): LiveScenario {
  const scenario: LiveScenario = { ...LIVING_QUERIES }
  const speed = values.ground_speed ?? values.modified_move_speed ?? 0
  for (const [name, value] of Object.entries(values)) {
    scenario[name] =
      DISTANCE_QUERIES.has(name) && value !== 0
        ? () => (now() - start) * Math.max(speed, value)
        : value
  }
  for (const [name, track] of Object.entries(tracks))
    if (track.length) scenario[name] = () => sampleTrack(track, now() - start)
  return scenario
}

/** A named scenario the project keeps for an entity. */
export type SavedScenario = {
  name: string
  values: ScenarioValues
  /** Queries that change over time, overriding their value in `values`. */
  tracks?: Record<string, DriveTrack>
  /** Variables held at a value, without the `variable.` prefix. */
  variables?: ScenarioValues
}

/** `salp/scenarios.json`: saved scenarios by entity identifier. */
const SCENARIO_FILE = 'salp/scenarios.json'
export type ScenarioFile = { version: 1; scenarios: Record<string, SavedScenario[]> }

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const finiteNumbers = (value: unknown): ScenarioValues =>
  Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1])
    )
  )

/** Read a scenario file; anything unreadable is an empty one. */
export function parseScenarioFile(value: unknown): ScenarioFile {
  const file: ScenarioFile = { version: 1, scenarios: {} }
  const scenarios = isRecord(value) && isRecord(value.scenarios) ? value.scenarios : {}
  for (const [owner, entries] of Object.entries(scenarios)) {
    if (!Array.isArray(entries)) continue
    const saved: SavedScenario[] = []
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) continue
      const variables = finiteNumbers(entry.variables)
      const tracks: Record<string, DriveTrack> = {}
      for (const [name, track] of Object.entries(isRecord(entry.tracks) ? entry.tracks : {})) {
        const keys = parseTrack(track)
        if (keys.length) tracks[name] = keys
      }
      saved.push({
        name: entry.name,
        values: finiteNumbers(entry.values),
        ...(Object.keys(tracks).length ? { tracks } : {}),
        ...(Object.keys(variables).length ? { variables } : {})
      })
    }
    if (saved.length) file.scenarios[owner] = saved
  }
  return file
}

function parseTrack(value: unknown): DriveTrack {
  if (!Array.isArray(value)) return []
  return value
    .filter(
      (key): key is [number, number] =>
        Array.isArray(key) &&
        key.length === 2 &&
        key.every(part => typeof part === 'number' && Number.isFinite(part))
    )
    .sort((left, right) => left[0] - right[0])
}

/** The file with `scenario` saved for `owner`, replacing one of the same name. */
export function withScenario(
  file: ScenarioFile,
  owner: string,
  scenario: SavedScenario
): ScenarioFile {
  const current = (file.scenarios[owner] ?? []).filter(entry => entry.name !== scenario.name)
  return {
    version: 1,
    scenarios: {
      ...file.scenarios,
      [owner]: [...current, scenario].sort((left, right) => left.name.localeCompare(right.name))
    }
  }
}

/** The file without `owner`'s scenario `name`. */
export function withoutScenario(file: ScenarioFile, owner: string, name: string): ScenarioFile {
  const remaining = (file.scenarios[owner] ?? []).filter(entry => entry.name !== name)
  const scenarios = { ...file.scenarios }
  if (remaining.length) scenarios[owner] = remaining
  else delete scenarios[owner]
  return { version: 1, scenarios }
}

/**
 * The file with `owner`'s scenario `from` called `to`. Throws when there is
 * no such scenario (any more) or another one has the name.
 */
export function renameScenario(
  file: ScenarioFile,
  owner: string,
  from: string,
  to: string
): ScenarioFile {
  if (from === to) return file
  const saved = file.scenarios[owner] ?? []
  const scenario = saved.find(entry => entry.name === from)
  if (!scenario) throw new Error(`There is no saved scenario “${from}” any more.`)
  if (saved.some(entry => entry.name === to))
    throw new Error(`A scenario called “${to}” already exists.`)
  return withScenario(withoutScenario(file, owner, from), owner, { ...scenario, name: to })
}

/** A track's value `seconds` into a loop of its last key's length. */
export function sampleTrack(track: DriveTrack, seconds: number): number {
  if (!track.length) return 0
  const length = track.at(-1)![0]
  const time = length > 0 ? ((seconds % length) + length) % length : 0
  if (time <= track[0]![0]) return track[0]![1]
  for (let index = 1; index < track.length; index++) {
    const [key, value] = track[index]!
    if (time <= key) {
      const [previousKey, previousValue] = track[index - 1]!
      return (
        previousValue + ((value - previousValue) * (time - previousKey)) / (key - previousKey || 1)
      )
    }
  }
  return track.at(-1)![1]
}

/** `0:0, 1:1, 2:0` as a track; null when it does not read as one. */
export function parseTrackText(text: string): DriveTrack | null {
  const keys: DriveTrack = []
  for (const part of text.split(',')) {
    if (!part.trim()) continue
    const match = /^\s*(-?\d+(?:\.\d+)?)\s*[:=]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(part)
    if (!match) return null
    keys.push([Number(match[1]), Number(match[2])])
  }
  return keys.length ? keys.sort((left, right) => left[0] - right[0]) : null
}

export function trackText(track: DriveTrack): string {
  return track.map(([time, value]) => `${time}:${value}`).join(', ')
}

/**
 * Change one entity's saved scenarios in the file as it is on disk (`raw`,
 * parsed), leaving every other entity's entries and any other key as they
 * are. Returns the JSON to write and the file as the dock reads it.
 */
export function updateScenarios(
  raw: unknown,
  owner: string,
  change: (file: ScenarioFile) => ScenarioFile
): { json: Record<string, unknown>; file: ScenarioFile } {
  const base = isRecord(raw) ? raw : {}
  const next = change(parseScenarioFile(base)).scenarios[owner] ?? []
  const scenarios = isRecord(base.scenarios) ? { ...base.scenarios } : {}
  if (next.length) scenarios[owner] = next
  else delete scenarios[owner]
  const json = { ...base, version: 1, scenarios }
  return { json, file: parseScenarioFile(json) }
}

type FileContext = Pick<PreviewContextBase, 'readText' | 'parseJsonc'> & {
  writeText?: (path: string, content: string) => Promise<unknown>
}

/** The project's saved scenarios (`salp/scenarios.json`); empty when there are none. */
export async function loadScenarioFile(context: FileContext | null): Promise<ScenarioFile> {
  const text = (await context?.readText(SCENARIO_FILE).catch(() => null)) ?? null
  return parseScenarioFile(text === null ? null : await context!.parseJsonc(text).catch(() => null))
}

/**
 * Change one owner's saved scenarios in the file as it is now, keeping
 * everything else in it. Refuses a file that exists but cannot be read,
 * rather than replace it.
 */
export async function updateScenarioFile(
  context: FileContext | null,
  owner: string,
  change: (file: ScenarioFile) => ScenarioFile
): Promise<ScenarioFile> {
  if (!context?.writeText) throw new Error('This preview cannot save scenarios.')
  const text = await context.readText(SCENARIO_FILE).catch(cause => {
    if (!isNotFound(cause)) throw cause
    return null
  })
  const raw =
    text === null || !text.trim() ? {} : await context.parseJsonc(text).catch(() => undefined)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${SCENARIO_FILE} is not valid JSON; fix it before saving scenarios.`)
  const { json, file } = updateScenarios(raw, owner, change)
  await context.writeText(SCENARIO_FILE, `${JSON.stringify(json, null, 2)}\n`)
  return file
}
