/**
 * Rename one of an entity's short names (`walk` for an animation,
 * `Texture.saddle`'s `saddle`) in the entity and the controllers it uses,
 * keeping comments. Short names belong to their entity, so a controller
 * another entity also uses is not edited; the caller refuses the rename then.
 */
import { renderResourcePointers } from '@salpland/editor-model'
import {
  childPointer,
  jsoncNodeValue,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'

export type ShortNameKind = 'animation' | 'texture' | 'geometry' | 'material' | 'particle' | 'sound'

/** Effects: their short names are what clip keyframes fire (`"effect": "smoke"`). */
const EFFECT_KINDS = ['particle', 'sound'] as const
export type EffectKind = (typeof EFFECT_KINDS)[number]
export const isEffectKind = (kind: ShortNameKind): kind is EffectKind =>
  (EFFECT_KINDS as readonly string[]).includes(kind)

export type FileText = { path: string; text: string }
type FileChange = { path: string; before: string; after: string }

const DESCRIPTION: Record<ShortNameKind, string> = {
  animation: 'animations',
  texture: 'textures',
  geometry: 'geometry',
  material: 'materials',
  particle: 'particle_effects',
  sound: 'sound_effects'
}
const NAMESPACE: Record<'texture' | 'geometry' | 'material', string> = {
  texture: 'texture',
  geometry: 'geometry',
  material: 'material'
}

/**
 * A valid short name. Animations may hold dots (vanilla's `move.arms`): an
 * animate list names them whole. Textures, geometries and materials are read
 * as `Texture.name`, where a dot would end the name, as the language service
 * reads it too.
 */
export function isShortName(kind: ShortNameKind, name: string): boolean {
  return (kind === 'animation' ? /^[a-z_][a-z0-9_.]*$/i : /^[a-z_][a-z0-9_]*$/i).test(name)
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The JSON root key holding the description (`minecraft:client_entity`, …). */
function ownerRoot(root: Json): string | null {
  return (
    ['minecraft:client_entity', 'minecraft:attachable'].find(key => isObject(root[key])) ?? null
  )
}

/** Definitions the owner can use for this rename, even in a file with other owners' controllers. */
export function shortNameUsers(entity: FileText, kind: ShortNameKind): Set<string> {
  const root = jsoncNodeValue(entity.text, '')
  const owner = isObject(root) && ownerRoot(root)
  const description =
    owner && jsoncNodeValue(entity.text, childPointer(childPointer('', owner), 'description'))
  if (!isObject(description)) return new Set()
  if (kind === 'animation' || isEffectKind(kind)) {
    const animations = isObject(description.animations) ? description.animations : {}
    return new Set(
      Object.values(animations).filter(
        (id): id is string =>
          typeof id === 'string' && (kind !== 'animation' || id.startsWith('controller.'))
      )
    )
  }
  const renders = description.render_controllers
  return new Set(
    Array.isArray(renders)
      ? renders.flatMap(entry =>
          typeof entry === 'string' ? [entry] : isObject(entry) ? Object.keys(entry) : []
        )
      : []
  )
}

/** `Texture.old` → `Texture.new` in a Molang string, any case, whole names only. */
export function renameInMolang(
  expression: string,
  namespace: string,
  from: string,
  to: string
): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return expression.replace(
    new RegExp(`(^|[^\\w.])(${namespace})\\.${escaped}(?![\\w.])`, 'gi'),
    (_match, before: string, prefix: string) => `${before}${prefix}.${to}`
  )
}

/** Rename keys equal to `from` in an `[name, {name: condition}]` list. */
function renameInWeightedList(
  text: string,
  pointer: string,
  from: string,
  to: string,
  verified: (name: string) => boolean
): string | null {
  const list = jsoncNodeValue(text, pointer)
  if (!Array.isArray(list)) return text
  // A full controller id can bypass the aliases whose ownership was checked.
  for (const entry of list) {
    if (typeof entry === 'string' && !verified(entry)) return null
    if (isObject(entry) && !Object.keys(entry).every(verified)) return null
  }
  let current: string | null = text
  list.forEach((entry, index) => {
    if (!current) return
    const at = childPointer(pointer, index)
    if (entry === from) current = replaceJsoncValue(current, at, to)
    else if (isObject(entry) && from in entry)
      current = renameJsoncProperty(current, childPointer(at, from), to)
  })
  return current
}

/** Point at every `effect` in a track entry: one effect object, or a list of them. */
function effectPointers(at: string, value: unknown, from: string): string[] {
  if (Array.isArray(value))
    return value.flatMap((entry, index) =>
      isObject(entry) && entry.effect === from ? [`${at}/${index}/effect`] : []
    )
  return isObject(value) && value.effect === from ? [`${at}/effect`] : []
}

/**
 * Rename the effect `from` fires in `file`: in the keyframes of its clips and
 * in the states of its animation controllers, only those whose id is in `only`.
 */
function renameFiredEffects(
  file: FileText,
  track: string,
  from: string,
  to: string,
  only: ReadonlySet<string>
): string | null {
  const pointers: string[] = []
  const clips = jsoncNodeValue(file.text, '/animations')
  for (const [id, clip] of Object.entries(isObject(clips) ? clips : {})) {
    if (!only.has(id) || !isObject(clip) || !isObject(clip[track])) continue
    for (const [time, keyframe] of Object.entries(clip[track] as Record<string, unknown>))
      pointers.push(
        ...effectPointers(
          `/animations/${pointerSegment(id)}/${track}/${pointerSegment(time)}`,
          keyframe,
          from
        )
      )
  }
  const controllers = jsoncNodeValue(file.text, '/animation_controllers')
  for (const [id, controller] of Object.entries(isObject(controllers) ? controllers : {})) {
    if (!only.has(id) || !isObject(controller) || !isObject(controller.states)) continue
    for (const [state, data] of Object.entries(controller.states as Record<string, unknown>))
      if (isObject(data))
        pointers.push(
          ...effectPointers(
            `/animation_controllers/${pointerSegment(id)}/states/${pointerSegment(state)}/${track}`,
            data[track],
            from
          )
        )
  }
  let text: string | null = file.text
  for (const pointer of pointers) if (text) text = replaceJsoncValue(text, pointer, to)
  return text
}

/** Whether a clip or controller definition fires the effect `name` on `track`. */
export function firesEffect(definition: unknown, track: string, name: string): boolean {
  if (!isObject(definition)) return false
  if (isObject(definition[track]))
    return Object.values(definition[track] as Record<string, unknown>).some(
      keyframe => effectPointers('', keyframe, name).length > 0
    )
  return isObject(definition.states)
    ? Object.values(definition.states as Record<string, unknown>).some(
        state => isObject(state) && effectPointers('', state[track], name).length > 0
      )
    : false
}

/**
 * The changes renaming `from` to `to` makes: the entity's own key and every
 * use in it, and uses in `controllers`: animation controllers for an
 * animation; for an effect, the keyframes and controller states in
 * `effectUsers` that fire it; render controllers otherwise. Null when the
 * entity has no such name, the new one is taken or invalid, or an edit does
 * not fit the files.
 */
export function renameShortName(
  entity: FileText,
  controllers: readonly FileText[],
  kind: ShortNameKind,
  from: string,
  to: string,
  /** For an effect: the clips and controllers (by id) in `controllers` to rename it in. */
  effectUsers: ReadonlySet<string> = new Set()
): FileChange[] | null {
  if (!isShortName(kind, to) || from === to) return null
  const root = jsoncNodeValue(entity.text, '')
  if (!isObject(root)) return null
  const owner = ownerRoot(root)
  if (!owner) return null
  const description = childPointer(childPointer('', owner), 'description')
  const names = childPointer(description, DESCRIPTION[kind])
  const declared = jsoncNodeValue(entity.text, names)
  if (!isObject(declared) || !(from in declared) || to in declared) return null
  let text = renameJsoncProperty(entity.text, childPointer(names, from), to)
  if (!text) return null
  const changes: FileChange[] = []
  const users = isEffectKind(kind) ? effectUsers : shortNameUsers(entity, kind)
  if (kind === 'animation') {
    const verified = (name: string) =>
      !name.startsWith('controller.') || Object.hasOwn(declared, name) || users.has(name)
    const legacy = jsoncNodeValue(entity.text, childPointer(description, 'animation_controllers'))
    if (Array.isArray(legacy)) {
      for (const entry of legacy) {
        const ids = isObject(entry) ? Object.values(entry) : [entry]
        if (ids.some(id => typeof id === 'string' && !verified(id))) return null
      }
    }
    text = renameInWeightedList(
      text,
      childPointer(childPointer(description, 'scripts'), 'animate'),
      from,
      to,
      verified
    )
    if (!text) return null
    for (const file of controllers) {
      const value = jsoncNodeValue(file.text, '/animation_controllers')
      let next: string | null = file.text
      for (const [id, controller] of Object.entries(isObject(value) ? value : {})) {
        if (!users.has(id)) continue
        const states = isObject(controller) && isObject(controller.states) ? controller.states : {}
        for (const state of Object.keys(states)) {
          if (!next) return null
          next = renameInWeightedList(
            next,
            `/animation_controllers/${pointerSegment(id)}/states/${pointerSegment(state)}/animations`,
            from,
            to,
            verified
          )
        }
      }
      if (!next) return null
      if (next !== file.text) changes.push({ path: file.path, before: file.text, after: next })
    }
  } else if (isEffectKind(kind)) {
    const track = kind === 'particle' ? 'particle_effects' : 'sound_effects'
    for (const file of controllers) {
      const next = renameFiredEffects(file, track, from, to, users)
      if (!next) return null
      if (next !== file.text) changes.push({ path: file.path, before: file.text, after: next })
    }
  } else {
    const namespace = NAMESPACE[kind]
    for (const file of controllers) {
      const renders = jsoncNodeValue(file.text, '/render_controllers')
      let next: string | null = file.text
      for (const [id, controller] of Object.entries(isObject(renders) ? renders : {})) {
        if (!users.has(id)) continue
        const base = childPointer('/render_controllers', id)
        const group =
          kind === 'geometry' ? 'geometries' : kind === 'material' ? 'materials' : 'textures'
        for (const pointer of renderResourcePointers(controller, base, group, true)) {
          const value = jsoncNodeValue(file.text, pointer) as string
          const renamed = renameInMolang(value, namespace, from, to)
          if (renamed === value) continue
          next = replaceJsoncValue(next, pointer, renamed)
          if (!next) return null
        }
      }
      if (!next) return null
      if (next !== file.text) changes.push({ path: file.path, before: file.text, after: next })
    }
  }
  return [{ path: entity.path, before: entity.text, after: text }, ...changes]
}

const pointerSegment = (segment: string) => segment.replace(/~/g, '~0').replace(/\//g, '~1')
