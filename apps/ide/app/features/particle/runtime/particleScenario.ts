import { particleBuiltins } from '@salplabs/particle-renderer/core'
import { createMemo, type StoreSetter } from '@solidjs/signals'
import {
  normalizeParticleVariableName,
  particleComponentPointer,
  particleVariableReport
} from '@salplabs/editor-particle'
import {
  SCENARIO_PRESETS,
  loadScenarioFile,
  queryKind,
  updateScenarioFile,
  type DriveTrack,
  type SavedScenario
} from '~/workbench/studio/scenario'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import type { ExpressionVariable } from '~/workbench/codeEditor/expressionVariableModel'
import type { FeatureRuntime } from '~/workbench/studio/runtime/featureRuntime'
import type { ParticlePreviewSettings } from '../types'
import type { ParticleDocument } from './particleDocument'
import { particleMovementSpeed, particleQueryValue } from './particleStageScene'

type Movement = ParticlePreviewSettings['movement']
const MOVEMENTS: readonly Movement[] = ['rest', 'walk', 'sprint']

/**
 * The test situation: how the emitter moves and what the game would supply.
 * Everything here belongs to the preview; the effect's file never sees it.
 */
export function createParticleScenario(options: {
  document: ParticleDocument
  features: FeatureRuntime
  context(): ParticlePreviewContext | null
  settings: ParticlePreviewSettings
  setSettings: StoreSetter<ParticlePreviewSettings>
}) {
  const { settings } = options
  const report = createMemo(() => particleVariableReport(options.document.parsed()))

  /** What the effect reads but never sets, plus names added by hand. */
  const variables = createMemo(() => {
    const read = report().external.map(entry => entry.name)
    const added = Object.keys(settings.variables).filter(name => !read.includes(name))
    return [...read, ...added].map(name => ({
      name,
      read: read.includes(name),
      value: settings.variables[name] ?? 0
    }))
  })
  const queries = createMemo(() =>
    report().queries.map(({ name }) => ({
      name,
      kind: queryKind(name),
      value: particleQueryValue(settings, name),
      track: settings.tracks[name] ?? null
    }))
  )
  /** Blocks to stand the effect in: the common ones, and those its End section names. */
  const blocks = createMemo(() => {
    const named = ['particle_expire_if_in_blocks', 'particle_expire_if_not_in_blocks'].flatMap(
      component => {
        const list = options.document.value(particleComponentPointer(component))
        return Array.isArray(list) ? list.filter(entry => typeof entry === 'string') : []
      }
    )
    return [...new Set(['minecraft:air', 'minecraft:water', 'minecraft:lava', ...named])]
  })
  const manual = () => options.document.effect()?.choices.rate === 'manual'

  options.features.expressionVariables((): ExpressionVariable[] => [
    ...particleBuiltins.map(({ name }) => ({ name, detail: 'Bedrock built-in' })),
    ...report().internal.map(name => ({ name, detail: 'Set by this effect' })),
    ...report().external.map(entry => ({ name: entry.name, detail: 'Supplied by the game' }))
  ])

  function setVariable(input: string, value: number): boolean {
    const name = normalizeParticleVariableName(input)
    if (!name) return false
    const next = Number.isFinite(value) ? value : 0
    if (settings.variables[name] !== next)
      options.setSettings(draft => {
        draft.variables[name] = next
      })
    return true
  }
  function removeVariable(name: string) {
    options.setSettings(draft => {
      Reflect.deleteProperty(draft.variables, name)
    })
  }
  function setQuery(name: string, value: number) {
    options.setSettings(draft => {
      draft.queries[name] = value
    })
  }
  /** Let a query follow keys over effect time, or stop. */
  function setTrack(name: string, track: DriveTrack | null) {
    options.setSettings(draft => {
      if (track) draft.tracks[name] = track
      else Reflect.deleteProperty(draft.tracks, name)
    })
  }
  function setMovement(movement: Movement) {
    options.setSettings(draft => {
      draft.movement = movement
    })
  }
  /** Back to an emitter at rest that gets nothing from the game. */
  function reset() {
    apply({ name: '', values: {} })
  }

  /** The situation as Model Studio's saved scenarios store one. */
  function current(): Omit<SavedScenario, 'name'> {
    const preset = SCENARIO_PRESETS.find(entry => entry.id === settings.movement)?.values
    return {
      values: {
        ...preset,
        ...settings.queries
      },
      ...(Object.keys(settings.variables).length ? { variables: { ...settings.variables } } : {}),
      ...(Object.keys(settings.tracks).length ? { tracks: { ...settings.tracks } } : {})
    }
  }
  function apply(saved: SavedScenario) {
    const queries = { ...saved.values }
    const movement =
      MOVEMENTS.find(id => particleMovementSpeed(id) === (queries.ground_speed ?? 0)) ?? 'rest'
    // What the movement already answers is not a value set by hand.
    const preset = SCENARIO_PRESETS.find(entry => entry.id === movement)?.values ?? {}
    for (const [name, value] of Object.entries(preset))
      if (queries[name] === value) Reflect.deleteProperty(queries, name)
    options.setSettings(draft => {
      draft.movement = movement
      draft.variables = { ...saved.variables }
      draft.queries = queries
      draft.tracks = { ...saved.tracks }
    })
  }

  return {
    owner: () => options.document.effect()?.identifier ?? 'particle',
    variables,
    queries,
    blocks,
    manual,
    setVariable,
    removeVariable,
    setQuery,
    setTrack,
    setMovement,
    reset,
    current,
    apply,
    canSave: () => !!options.context()?.writeText,
    load: () => loadScenarioFile(options.context()),
    update: (
      ...change: Parameters<typeof updateScenarioFile> extends [unknown, ...infer Rest]
        ? Rest
        : never
    ) => updateScenarioFile(options.context(), ...change)
  }
}

export type ParticleScenario = ReturnType<typeof createParticleScenario>
