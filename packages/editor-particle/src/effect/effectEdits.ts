import { isJsonObject, type Jsonc } from '@salpland/json-source'
import type { Edits, Lines } from '@salpland/json-source/tape'
import { EffectDraft } from './effectDraft'
import {
  applyParticleTemplate,
  setParticleSprite,
  setParticleUvMode,
  type ParticleSpriteLayout,
  type ParticleTemplateRecipe,
  type ParticleUvMode
} from './sprite'
import {
  PARTICLE_CHOICES,
  particleComponentPointer,
  particleSetting,
  particleSettingPointer,
  type ParticleChoiceId
} from './recipe'
import { writeParticleValue, type ParticleValue } from './values'

/**
 * Every change the studio makes to an effect. Comments, unknown components and
 * versioned Molang survive.
 */
export type ParticleEffectEdit =
  | { kind: 'set'; pointer: string; value: unknown }
  | { kind: 'unset'; pointer: string }
  | { kind: 'value'; pointer: string; value: ParticleValue }
  | { kind: 'choice'; choice: ParticleChoiceId; option: string }
  /** An optional part of a section, by its catalog id. */
  | { kind: 'addSetting'; setting: string }
  | { kind: 'removeSetting'; setting: string }
  | { kind: 'removeComponent'; component: string }
  | { kind: 'renameEvent'; from: string; to: string }
  | { kind: 'uvMode'; mode: ParticleUvMode }
  | {
      kind: 'sprite'
      texture: string
      mode: Exclude<ParticleUvMode, 'full'>
      layout: ParticleSpriteLayout
    }
  | {
      kind: 'template'
      template: ParticleTemplateRecipe
      texture: string
      mode: Exclude<ParticleUvMode, 'full'>
      layout: ParticleSpriteLayout
    }
  | { kind: 'batch'; edits: readonly ParticleEffectEdit[] }

const EVENTS = '/particle_effect/events'

/** Adds the changes for a particle edit to `edits`. Returns false if it does not fit the file. */
export function collectParticleEffectEdits<T extends Lines>(
  edits: Edits<T>,
  edit: ParticleEffectEdit
): boolean {
  const { tape } = edits
  if (tape.isBroken || !tape.count) return false
  const draft = new EffectDraft(tape)
  if (!change(draft, edit)) return false
  edits.writeDifference(0, draft.before, draft.after)
  return true
}

/** Applies a particle edit to a closed `Jsonc` file. */
export function applyParticleEffectEdit(source: Jsonc, edit: ParticleEffectEdit): Jsonc | null {
  return source.change((_, edits) => collectParticleEffectEdits(edits, edit))
}

function change(draft: EffectDraft, edit: ParticleEffectEdit): boolean {
  switch (edit.kind) {
    case 'set':
      return draft.set(edit.pointer, edit.value)
    case 'unset':
      return draft.unset(edit.pointer)
    case 'value':
      return draft.set(edit.pointer, writeParticleValue(edit.value))
    case 'choice':
      return switchChoice(draft, edit.choice, edit.option)
    case 'addSetting':
      return addSetting(draft, edit.setting)
    case 'removeSetting':
      return removeSetting(draft, edit.setting)
    case 'removeComponent':
      return draft.unset(particleComponentPointer(edit.component))
    case 'renameEvent':
      return renameEvent(draft, edit.from, edit.to)
    case 'uvMode':
      return setParticleUvMode(draft, edit.mode)
    case 'sprite':
      return setParticleSprite(draft, edit.texture, edit.mode, edit.layout)
    case 'template':
      return applyParticleTemplate(draft, edit.template, edit.texture, edit.mode, edit.layout)
    case 'batch':
      return edit.edits.every(entry => change(draft, entry))
  }
}

function addSetting(draft: EffectDraft, id: string): boolean {
  const setting = particleSetting(id)
  if (!setting) return false
  const needed = setting.needs && particleComponentPointer(setting.needs)
  if (needed && !draft.has(needed) && !draft.set(needed, {})) return false
  const pointer = particleSettingPointer(setting)
  return draft.has(pointer) || draft.set(pointer, setting.seed)
}

function removeSetting(draft: EffectDraft, id: string): boolean {
  const setting = particleSetting(id)
  if (!setting) return false
  const pointer = particleSettingPointer(setting)
  if (!draft.has(pointer)) return true
  // A component goes with its last setting, except for the one that start speed needs.
  const component = particleComponentPointer(setting.component)
  const settings = draft.read(component)
  const isLast = isJsonObject(settings) && Object.keys(settings).length === 1
  return draft.unset(
    isLast && setting.component !== 'particle_motion_dynamic' ? component : pointer
  )
}

function switchChoice(draft: EffectDraft, id: ParticleChoiceId, option: string): boolean {
  const options = PARTICLE_CHOICES[id]
  const target = options.find(entry => entry.id === option)
  if (!target) return false
  const pointer = particleComponentPointer(target.component)
  const isAuthored = draft.has(pointer)
  const others = options
    .filter(entry => entry !== target)
    .map(entry => particleComponentPointer(entry.component))
    .filter(other => draft.has(other))
  const previous = others.length ? draft.read(others[0]!) : undefined
  for (const other of others) draft.unset(other)
  if (isAuthored) return true
  const next: Record<string, unknown> = { ...target.seed }
  if (isJsonObject(previous))
    for (const key of target.keys) {
      if (!Object.hasOwn(previous, key)) continue
      // Neither has a center to face, so the direction is always a vector.
      const facesCenter =
        (target.id === 'point' || target.id === 'custom') &&
        key === 'direction' &&
        typeof previous[key] === 'string'
      if (!facesCenter) next[key] = previous[key]
    }
  return draft.set(pointer, next)
}

function renameEvent(draft: EffectDraft, from: string, to: string): boolean {
  const name = to.trim()
  if (!name || name === from) return true
  const events = draft.read(EVENTS)
  if (isJsonObject(events) && Object.hasOwn(events, from)) {
    if (Object.hasOwn(events, name)) return false
    events[name] = events[from]
    Reflect.deleteProperty(events, from)
  }
  const renamed = (value: unknown) => (value === from ? name : value)
  const rename = (owner: unknown, key: string) => {
    if (!isJsonObject(owner) || !Object.hasOwn(owner, key)) return
    const value = owner[key]
    owner[key] = Array.isArray(value) ? value.map(renamed) : renamed(value)
  }
  for (const component of ['emitter_lifetime_events', 'particle_lifetime_events']) {
    const read = (key?: string) => draft.read(particleComponentPointer(component, key))
    rename(read(), 'creation_event')
    rename(read(), 'expiration_event')
    for (const map of [read('timeline'), read('travel_distance_events')])
      if (isJsonObject(map)) for (const key of Object.keys(map)) rename(map, key)
    for (const entry of [read('looping_travel_distance_events')].flat()) rename(entry, 'effects')
  }
  const collisions = draft.read(particleComponentPointer('particle_motion_collision', 'events'))
  for (const entry of [collisions].flat()) rename(entry, 'event')
  return true
}
