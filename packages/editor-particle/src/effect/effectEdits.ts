import { type Jsonc, childPointer } from '@salpland/json-source'
import {
  ARRAY,
  Edits,
  NONE,
  OBJECT,
  STRING,
  TapeEditor,
  type Lines,
  type Tape
} from '@salpland/json-source/tape'
import { setMolangPath } from './jsonc'
import {
  collectParticleSprite,
  collectParticleTemplate,
  collectParticleUvMode,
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

const COMPONENTS = '/particle_effect/components'
const EVENTS = '/particle_effect/events'

/** Collects a particle edit directly onto `edits` against `tape`. Returns false if it does not fit. */
export function collectParticleEffectEdits<T extends Lines>(
  tape: Tape<T>,
  edits: Edits<T>,
  edit: ParticleEffectEdit
): boolean {
  if (tape.isBroken || !tape.count) return false
  const editor = new TapeEditor(tape, edits)
  if (!applyToEditor(editor, edit)) return false
  editor.flush()
  return true
}

/** Applies a particle edit to a closed `Jsonc` file. */
export function applyParticleEffectEdit(source: Jsonc, edit: ParticleEffectEdit): Jsonc | null {
  return source.change((tape, edits) => collectParticleEffectEdits(tape, edits, edit))
}

function applyToEditor<T extends Lines>(
  editor: TapeEditor<T>,
  edit: ParticleEffectEdit
): boolean {
  const { tape } = editor
  switch (edit.kind) {
    case 'set':
      return setMolangPath(editor, edit.pointer, edit.value)
    case 'unset': {
      const entry = tape.find(edit.pointer)
      return entry === NONE ? true : editor.remove(entry)
    }
    case 'value':
      return setMolangPath(editor, edit.pointer, writeParticleValue(edit.value))
    case 'choice':
      return switchChoice(editor, edit.choice, edit.option)
    case 'addSetting':
      return addSetting(editor, edit.setting)
    case 'removeSetting':
      return removeSetting(editor, edit.setting)
    case 'removeComponent': {
      const entry = tape.find(particleComponentPointer(edit.component))
      return entry === NONE ? true : editor.remove(entry)
    }
    case 'renameEvent':
      return renameEvent(editor, edit.from, edit.to)
    case 'uvMode':
      return collectParticleUvMode(editor, edit.mode)
    case 'sprite':
      return collectParticleSprite(editor, edit.texture, edit.mode, edit.layout)
    case 'template':
      return collectParticleTemplate(editor, edit.template, edit.texture, edit.mode, edit.layout)
    case 'batch':
      return edit.edits.every(entry => applyToEditor(editor, entry))
  }
}

function addSetting<T extends Lines>(editor: TapeEditor<T>, id: string): boolean {
  const setting = particleSetting(id)
  if (!setting) return false
  const { tape } = editor
  const pointer = particleSettingPointer(setting)
  if (setting.needs && tape.find(particleComponentPointer(setting.needs)) === NONE) {
    if (!setMolangPath(editor, particleComponentPointer(setting.needs), {})) return false
  }
  if (tape.find(pointer) !== NONE) return true
  return setMolangPath(editor, pointer, structuredClone(setting.seed))
}

function removeSetting<T extends Lines>(editor: TapeEditor<T>, id: string): boolean {
  const setting = particleSetting(id)
  if (!setting) return false
  const { tape } = editor
  const pointer = particleSettingPointer(setting)
  const entry = tape.find(pointer)
  if (entry === NONE) return true
  if (setting.key && setting.component !== 'particle_motion_dynamic') {
    const component = tape.find(particleComponentPointer(setting.component))
    if (component !== NONE && tape.kind(component) === OBJECT) {
      let remaining = 0
      for (let at = component + 1; at < tape.after(component); at = tape.after(at)) {
        if (at !== entry) remaining++
      }
      if (remaining === 0) return editor.remove(component)
    }
  }
  return editor.remove(entry)
}

function switchChoice<T extends Lines>(
  editor: TapeEditor<T>,
  id: ParticleChoiceId,
  option: string
): boolean {
  const { tape } = editor
  const options = PARTICLE_CHOICES[id]
  const target = options.find(entry => entry.id === option)
  if (!target) return false
  const authored = options
    .map(entry => ({ entry, at: tape.find(particleComponentPointer(entry.component)) }))
    .filter(({ at }) => at !== NONE)
  if (authored.length === 1 && authored[0]!.entry === target) return true
  // Keep the first authored option's position and comments by renaming it.
  const [current, ...stale] = authored.filter(({ entry }) => entry !== target)
  for (const { at } of stale) if (!editor.remove(at)) return false
  const pointer = particleComponentPointer(target.component)
  if (authored.some(({ entry }) => entry === target)) {
    return current ? editor.remove(current.at) : true
  }
  if (!current) return setMolangPath(editor, pointer, structuredClone(target.seed))
  editor.rename(current.at, `minecraft:${target.component}`)
  if (tape.kind(current.at) !== OBJECT) {
    editor.replace(current.at, structuredClone(target.seed))
    return true
  }
  const kept = new Set<string>()
  for (let at = current.at + 1; at < tape.after(current.at); at = tape.after(at)) {
    const key = tape.keyText(at)
    // Neither has a center to face, so the direction is always a vector.
    const facesCenter =
      (target.id === 'point' || target.id === 'custom') &&
      key === 'direction' &&
      tape.kind(at) === STRING
    if (target.keys.includes(key) && !facesCenter) {
      kept.add(key)
      continue
    }
    editor.remove(at)
  }
  for (const [key, value] of Object.entries(target.seed)) {
    if (kept.has(key)) continue
    editor.append(current.at, key, structuredClone(value))
  }
  return true
}

function renameEvent<T extends Lines>(editor: TapeEditor<T>, from: string, to: string): boolean {
  const { tape } = editor
  const name = to.trim()
  if (!name || name === from) return true
  const eventsEntry = tape.find(EVENTS)
  if (eventsEntry !== NONE && tape.kind(eventsEntry) === OBJECT) {
    const existing = tape.named(eventsEntry, from)
    if (existing !== NONE) {
      if (tape.named(eventsEntry, name) !== NONE) return false
      editor.rename(existing, name)
    }
  }
  const rewriteEntry = (entry: number) => {
    if (entry === NONE) return
    const kind = tape.kind(entry)
    if (kind === STRING) {
      if (tape.string(entry) === from) editor.replace(entry, name)
    } else if (kind === ARRAY) {
      for (let at = entry + 1; at < tape.after(entry); at = tape.after(at)) {
        if (tape.kind(at) === STRING && tape.string(at) === from) editor.replace(at, name)
      }
    }
  }
  const components = tape.find(COMPONENTS)
  if (components === NONE || tape.kind(components) !== OBJECT) return true
  for (const owner of ['emitter', 'particle']) {
    const lifetime = tape.named(components, `minecraft:${owner}_lifetime_events`)
    if (lifetime === NONE || tape.kind(lifetime) !== OBJECT) continue
    rewriteEntry(tape.named(lifetime, 'creation_event'))
    rewriteEntry(tape.named(lifetime, 'expiration_event'))
    for (const mapName of ['timeline', 'travel_distance_events']) {
      const map = tape.named(lifetime, mapName)
      if (map === NONE || tape.kind(map) !== OBJECT) continue
      for (let at = map + 1; at < tape.after(map); at = tape.after(at)) rewriteEntry(at)
    }
    const looping = tape.named(lifetime, 'looping_travel_distance_events')
    if (looping !== NONE && tape.kind(looping) === ARRAY) {
      for (let at = looping + 1; at < tape.after(looping); at = tape.after(at)) {
        if (tape.kind(at) === OBJECT) rewriteEntry(tape.named(at, 'effects'))
      }
    }
  }
  const collision = tape.named(components, 'minecraft:particle_motion_collision')
  if (collision !== NONE && tape.kind(collision) === OBJECT) {
    const events = tape.named(collision, 'events')
    if (events !== NONE) {
      if (tape.kind(events) === ARRAY) {
        for (let at = events + 1; at < tape.after(events); at = tape.after(at)) {
          if (tape.kind(at) === OBJECT) rewriteEntry(tape.named(at, 'event'))
        }
      } else if (tape.kind(events) === OBJECT) {
        rewriteEntry(tape.named(events, 'event'))
      }
    }
  }
  return true
}
