import {
  appendJsoncObjectProperty,
  childPointer,
  hasJsoncValue,
  jsoncNodeValue,
  jsoncObjectKeys,
  removeJsoncProperty,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'
import { setJsoncPath } from './jsonc'
import {
  applyParticleSprite,
  applyParticleTemplate,
  applyParticleUvMode,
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
 * Every change the studio makes to an effect. Each edit maps authored JSONC
 * text to new text, or `null` when it cannot be represented; comments,
 * unknown components and versioned Molang survive.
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

export function applyParticleEffectEdit(source: string, edit: ParticleEffectEdit): string | null {
  switch (edit.kind) {
    case 'set':
      return setJsoncPath(source, edit.pointer, edit.value)
    case 'unset':
      return hasJsoncValue(source, edit.pointer)
        ? removeJsoncProperty(source, edit.pointer)
        : source
    case 'value':
      return setJsoncPath(source, edit.pointer, writeParticleValue(edit.value))
    case 'choice':
      return switchChoice(source, edit.choice, edit.option)
    case 'addSetting':
      return addSetting(source, edit.setting)
    case 'removeSetting':
      return removeSetting(source, edit.setting)
    case 'removeComponent':
      return applyParticleEffectEdit(source, {
        kind: 'unset',
        pointer: particleComponentPointer(edit.component)
      })
    case 'renameEvent':
      return renameEvent(source, edit.from, edit.to)
    case 'uvMode':
      return applyParticleUvMode(source, edit.mode)
    case 'sprite':
      return applyParticleSprite(source, edit.texture, edit.mode, edit.layout)
    case 'template':
      return applyParticleTemplate(source, edit.template, edit.texture, edit.mode, edit.layout)
    case 'batch': {
      let result: string | null = source
      for (const entry of edit.edits) {
        result = applyParticleEffectEdit(result, entry)
        if (result === null) return null
      }
      return result
    }
  }
}

function addSetting(source: string, id: string): string | null {
  const setting = particleSetting(id)
  if (!setting) return null
  const pointer = particleSettingPointer(setting)
  let result: string | null = source
  if (setting.needs && !hasJsoncValue(result, particleComponentPointer(setting.needs)))
    result = setJsoncPath(result, particleComponentPointer(setting.needs), {})
  if (!result || hasJsoncValue(result, pointer)) return result
  return setJsoncPath(result, pointer, structuredClone(setting.seed))
}

function removeSetting(source: string, id: string): string | null {
  const setting = particleSetting(id)
  if (!setting) return null
  const pointer = particleSettingPointer(setting)
  if (!hasJsoncValue(source, pointer)) return source
  const result = removeJsoncProperty(source, pointer)
  if (!result || !setting.key) return result
  // An empty component does nothing, except physics: without it, start speed is ignored.
  const component = particleComponentPointer(setting.component)
  if (setting.component === 'particle_motion_dynamic' || jsoncObjectKeys(result, component).length)
    return result
  return removeJsoncProperty(result, component)
}

function switchChoice(source: string, id: ParticleChoiceId, option: string): string | null {
  const options = PARTICLE_CHOICES[id]
  const target = options.find(entry => entry.id === option)
  if (!target) return null
  const authored = options.filter(entry =>
    hasJsoncValue(source, particleComponentPointer(entry.component))
  )
  if (authored.length === 1 && authored[0] === target) return source
  let result: string | null = source
  // Keep the first authored option's position and comments by renaming it.
  const [current, ...stale] = authored.filter(entry => entry !== target)
  for (const entry of stale) {
    result = removeJsoncProperty(result, particleComponentPointer(entry.component))
    if (!result) return null
  }
  const pointer = particleComponentPointer(target.component)
  if (authored.includes(target)) {
    return current
      ? removeJsoncProperty(result, particleComponentPointer(current.component))
      : result
  }
  if (!current) return setJsoncPath(result, pointer, structuredClone(target.seed))
  const body = jsoncNodeValue(result, particleComponentPointer(current.component))
  result = renameJsoncProperty(
    result,
    particleComponentPointer(current.component),
    `minecraft:${target.component}`
  )
  if (!result) return null
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return replaceJsoncValue(result, pointer, structuredClone(target.seed))
  for (const key of jsoncObjectKeys(result, pointer)) {
    // Neither has a center to face, so the direction is always a vector.
    const facesCenter =
      (target.id === 'point' || target.id === 'custom') &&
      key === 'direction' &&
      typeof (body as Record<string, unknown>)[key] === 'string'
    if (target.keys.includes(key) && !facesCenter) continue
    result = removeJsoncProperty(result, childPointer(pointer, key))
    if (!result) return null
  }
  for (const [key, value] of Object.entries(target.seed)) {
    if (hasJsoncValue(result, childPointer(pointer, key))) continue
    result = appendJsoncObjectProperty(result, pointer, key, structuredClone(value))
    if (!result) return null
  }
  return result
}

function renameEvent(source: string, from: string, to: string): string | null {
  const name = to.trim()
  if (!name || name === from) return source
  let result: string | null = source
  if (hasJsoncValue(result, childPointer(EVENTS, from))) {
    result = renameJsoncProperty(result, childPointer(EVENTS, from), name)
    if (!result) return null
  }
  const rewrite = (pointer: string) => {
    if (!result) return
    const value = jsoncNodeValue(result, pointer)
    if (value === from) result = replaceJsoncValue(result, pointer, name)
    else if (Array.isArray(value) && value.includes(from))
      result = replaceJsoncValue(
        result,
        pointer,
        value.map(entry => (entry === from ? name : entry))
      )
  }
  for (const owner of ['emitter', 'particle']) {
    const lifetime = childPointer(COMPONENTS, `minecraft:${owner}_lifetime_events`)
    rewrite(childPointer(lifetime, 'creation_event'))
    rewrite(childPointer(lifetime, 'expiration_event'))
    for (const map of ['timeline', 'travel_distance_events']) {
      const pointer = childPointer(lifetime, map)
      for (const key of result ? jsoncObjectKeys(result, pointer) : [])
        rewrite(childPointer(pointer, key))
    }
    const looping = childPointer(lifetime, 'looping_travel_distance_events')
    const loops = result ? jsoncNodeValue(result, looping) : undefined
    if (Array.isArray(loops))
      loops.forEach((_, index) => rewrite(childPointer(childPointer(looping, index), 'effects')))
  }
  const collision = particleComponentPointer('particle_motion_collision', 'events')
  const events = result ? jsoncNodeValue(result, collision) : undefined
  if (Array.isArray(events))
    events.forEach((_, index) => rewrite(childPointer(childPointer(collision, index), 'event')))
  else if (events) rewrite(childPointer(collision, 'event'))
  return result
}
