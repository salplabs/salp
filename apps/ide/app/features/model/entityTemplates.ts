/**
 * New parts for an entity from templates: each returns the files to create
 * and the comment-preserving edits to the entity (and its controllers) that
 * put the new part to use, or a reason it does not fit.
 */
import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  childPointer,
  jsoncNodeValue,
  removeJsoncNode,
  replaceJsoncValue
} from '@salpland/json-source'

export type EntityTemplate = 'locomotion' | 'variant-skins'

export type TemplateFile = { path: string; text: string }
export type TemplateResult =
  | { created: TemplateFile[]; edited: { path: string; before: string; after: string }[] }
  | { error: string }

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function ownerKey(root: unknown): string | null {
  if (!isObject(root)) return null
  return (
    ['minecraft:client_entity', 'minecraft:attachable'].find(key => isObject(root[key])) ?? null
  )
}

/** `demo:pig` → `pig`, safe for identifiers and file names. */
export function entityShortId(identifier: string): string {
  return (identifier.split(':').pop() ?? identifier).replace(/[^a-z0-9_]/gi, '_').toLowerCase()
}

/** Path prefix for files beside the owner's folder, empty for a project-root pack. */
export function resourcePackPrefix(path: string, pack?: string): string {
  const normalized = path.replace(/\\/g, '/')
  if (pack && normalized.startsWith(`${pack}/`)) return `${pack}/`
  const folder = normalized.search(/(^|\/)(?:entity|attachables)\//)
  return folder > 0 ? normalized.slice(0, folder + 1) : ''
}

/**
 * A walk/idle animation controller: `default` plays `idle` (when the entity
 * has it) and moves to `moving` while the entity moves, which plays `walk`.
 */
export function locomotionTemplate(entity: TemplateFile, pack?: string): TemplateResult {
  const root = jsoncNodeValue(entity.text, '')
  const owner = ownerKey(root)
  if (!owner) return { error: 'Only client entities and attachables take a controller.' }
  const description = (root as Json)[owner] as Json
  const descriptionJson = isObject(description.description) ? description.description : {}
  const identifier =
    typeof descriptionJson.identifier === 'string' ? descriptionJson.identifier : 'entity'
  const short = entityShortId(identifier)
  const id = `controller.animation.${short}.locomotion`
  const animations = isObject(descriptionJson.animations) ? descriptionJson.animations : {}
  if (Object.values(animations).includes(id) || 'locomotion' in animations)
    return { error: 'This entity already has a locomotion controller.' }
  const has = (name: string) => (name in animations ? [name] : [])
  const controller = {
    format_version: '1.10.0',
    animation_controllers: {
      [id]: {
        initial_state: 'default',
        states: {
          default: {
            animations: has('idle'),
            transitions: [{ moving: 'query.modified_move_speed > 0.1' }],
            blend_transition: 0.2
          },
          moving: {
            animations: has('walk'),
            transitions: [{ default: 'query.modified_move_speed <= 0.1' }],
            blend_transition: 0.2
          }
        }
      }
    }
  }
  const base = childPointer(childPointer('', owner), 'description')
  let text: string | null = entity.text
  text = isObject(descriptionJson.animations)
    ? appendJsoncObjectProperty(text, childPointer(base, 'animations'), 'locomotion', id)
    : appendJsoncObjectProperty(text, base, 'animations', { locomotion: id })
  if (!text) return { error: 'The entity file has no room for the controller.' }
  const scripts = isObject(descriptionJson.scripts) ? descriptionJson.scripts : null
  text = Array.isArray(scripts?.animate)
    ? appendJsoncArrayItem(
        text,
        childPointer(childPointer(base, 'scripts'), 'animate'),
        'locomotion'
      )
    : scripts
      ? appendJsoncObjectProperty(text, childPointer(base, 'scripts'), 'animate', ['locomotion'])
      : appendJsoncObjectProperty(text, base, 'scripts', { animate: ['locomotion'] })
  if (!text) return { error: 'The entity file has no room for the controller.' }
  return {
    created: [
      {
        path: `${resourcePackPrefix(entity.path, pack)}animation_controllers/${short}.animation_controllers.json`,
        text: `${JSON.stringify(controller, null, 2)}\n`
      }
    ],
    edited: [{ path: entity.path, before: entity.text, after: text }]
  }
}

/**
 * Gather a render controller's textures into `Array.skins`, picked by
 * `query.variant`: every texture the entity declares becomes a variant.
 */
export function variantSkinsTemplate(
  entity: TemplateFile,
  renderController: TemplateFile,
  controllerId: string
): TemplateResult {
  const root = jsoncNodeValue(entity.text, '')
  const owner = ownerKey(root)
  const description = owner ? ((root as Json)[owner] as Json).description : null
  const textures =
    isObject(description) && isObject(description.textures) ? description.textures : {}
  const names = Object.keys(textures)
  if (names.length < 2) return { error: 'Declare at least two textures to make variants of.' }
  const base = childPointer('/render_controllers', controllerId)
  const controller = jsoncNodeValue(renderController.text, base)
  if (!isObject(controller)) return { error: `${controllerId} is not in its file.` }
  const arrays = isObject(controller.arrays) ? controller.arrays : null
  const group = arrays && isObject(arrays.textures) ? arrays.textures : null
  if (group && 'Array.skins' in group) return { error: `${controllerId} already has Array.skins.` }
  const entries = names.map(name => `Texture.${name}`)
  let text: string | null = renderController.text
  text = group
    ? appendJsoncObjectProperty(
        text,
        childPointer(childPointer(base, 'arrays'), 'textures'),
        'Array.skins',
        entries
      )
    : arrays
      ? appendJsoncObjectProperty(text, childPointer(base, 'arrays'), 'textures', {
          'Array.skins': entries
        })
      : appendJsoncObjectProperty(text, base, 'arrays', { textures: { 'Array.skins': entries } })
  if (!text) return { error: `${controllerId} has no room for the array.` }
  text = Array.isArray(controller.textures)
    ? replaceJsoncValue(text, childPointer(base, 'textures'), ['Array.skins[query.variant]'])
    : appendJsoncObjectProperty(text, base, 'textures', ['Array.skins[query.variant]'])
  if (!text) return { error: `${controllerId} has no room for the array.` }
  return {
    created: [],
    edited: [{ path: renderController.path, before: renderController.text, after: text }]
  }
}

/**
 * Name a clip in the entity, so its scripts and controllers can use it: adds
 * `name` (or `name_2`, `name_3`… when taken, as clip ids are) under `description.animations`.
 */
export function nameClipEdit(
  entity: TemplateFile,
  clipId: string,
  name: string
): { text: string; name: string } | { error: string } {
  const root = jsoncNodeValue(entity.text, '')
  const owner = ownerKey(root)
  if (!owner) return { error: 'Only client entities and attachables name clips.' }
  const definition = (root as Json)[owner] as Json
  const description = isObject(definition.description) ? definition.description : {}
  const animations = isObject(description.animations) ? description.animations : null
  const existing = animations && Object.entries(animations).find(([, id]) => id === clipId)
  if (existing) return { text: entity.text, name: existing[0] }
  let unique = name
  for (let index = 2; animations && unique in animations; index++) unique = `${name}_${index}`
  const base = childPointer(childPointer('', owner), 'description')
  const text = animations
    ? appendJsoncObjectProperty(entity.text, childPointer(base, 'animations'), unique, clipId)
    : appendJsoncObjectProperty(entity.text, base, 'animations', { [unique]: clipId })
  return text ? { text, name: unique } : { error: 'The entity file has no room for the clip.' }
}

/**
 * Forget a deleted clip in the entity: drop the short names that point at
 * it and the `scripts.animate` entries that start them. Controllers that
 * still name it are reported, not changed.
 */
export function unnameClipEdit(
  entity: TemplateFile,
  clipId: string
): { text: string; names: string[] } | { error: string } {
  const root = jsoncNodeValue(entity.text, '')
  const owner = ownerKey(root)
  if (!owner) return { error: 'Only client entities and attachables name clips.' }
  const definition = (root as Json)[owner] as Json
  const description = isObject(definition.description) ? definition.description : {}
  const animations = isObject(description.animations) ? description.animations : {}
  const names = Object.entries(animations)
    .filter(([, id]) => id === clipId)
    .map(([name]) => name)
  if (!names.length) return { text: entity.text, names }
  const base = childPointer(childPointer('', owner), 'description')
  let text: string | null = entity.text
  const scripts = isObject(description.scripts) ? description.scripts : {}
  const animate = Array.isArray(scripts.animate) ? scripts.animate : []
  // Last first, so earlier indices stay valid.
  for (let index = animate.length - 1; index >= 0 && text; index--) {
    const entry = animate[index]
    const name = typeof entry === 'string' ? entry : isObject(entry) ? Object.keys(entry)[0] : null
    if (name && names.includes(name))
      text = removeJsoncNode(
        text,
        childPointer(childPointer(childPointer(base, 'scripts'), 'animate'), String(index))
      )
  }
  for (const name of names)
    if (text) text = removeJsoncNode(text, childPointer(childPointer(base, 'animations'), name))
  return text ? { text, names } : { error: 'The entity file could not be edited.' }
}
