/**
 * Render controllers as an editable model: what each draws (geometry,
 * texture layers), its resource arrays, its material and part visibility
 * rules in the order the game applies them, its tints, UV animation and
 * lighting. Edits rewrite the controller file's JSONC in place, keeping
 * comments and formatting, and return null when the source no longer has
 * the shape the edit expects.
 */
import {
  type Jsonc,
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  childPointer,
  jsoncArrayLength,
  jsoncNodeValue,
  jsoncObjectKeys,
  removeJsoncNode,
  renameJsoncProperty,
  replaceJsoncValue,
  moveJsoncItem as moveItem
} from '@salpland/json-source'
import { isMolangExpressionObject } from '@salpland/molang/json'
import {
  arrayBoneRules,
  fieldLiteral,
  fieldText as text,
  isJsonObject as isObject,
  putJsoncValue as putValue,
  type BoneRule,
  type BoneRuleEdits
} from './jsoncEdits'

export const RENDER_CONTROLLER_ARRAY_GROUPS = ['textures', 'geometries', 'materials'] as const
export type RenderControllerArrayGroup = (typeof RENDER_CONTROLLER_ARRAY_GROUPS)[number]
export type RenderControllerArray = { name: string; entries: string[] }

/** `materials` and `part_visibility` entries: a bone pattern and a material or condition. */
export type RenderControllerRuleKey = 'materials' | 'part_visibility'
type RenderControllerRule = BoneRule

export const RENDER_CONTROLLER_COLOR_KEYS = [
  'color',
  'overlay_color',
  'is_hurt_color',
  'on_fire_color'
] as const
export type RenderControllerColorKey = (typeof RENDER_CONTROLLER_COLOR_KEYS)[number]
/** Each channel a number or Molang, as written. */
export type RenderControllerColor = { r: string; g: string; b: string; a: string }

export type RenderControllerUvAnim = { offset: [string, string]; scale: [string, string] }

export type RenderControllerFlag = 'ignore_lighting' | 'filter_lighting'

export type RenderControllerModel = {
  id: string
  /** The geometry expression, or null when the controller draws the default geometry. */
  geometry: string | null
  /** Texture layers, bottom first. */
  textures: string[]
  arrays: Record<RenderControllerArrayGroup, RenderControllerArray[]>
  materials: RenderControllerRule[]
  partVisibility: RenderControllerRule[]
  colors: Partial<Record<RenderControllerColorKey, RenderControllerColor>>
  uvAnim: RenderControllerUvAnim | null
  lightColorMultiplier: string | null
  flags: Partial<Record<RenderControllerFlag, boolean>>
}

function rules(value: unknown): RenderControllerRule[] {
  const list: RenderControllerRule[] = []
  for (const entry of Array.isArray(value) ? value : [])
    if (isObject(entry))
      for (const [pattern, rule] of Object.entries(entry)) list.push({ pattern, value: text(rule) })
  return list
}

function pair(value: unknown, fallback: string): [string, string] {
  const list = Array.isArray(value) ? value : []
  return [text(list[0]) || fallback, text(list[1]) || fallback]
}

export function readRenderController(id: string, controller: unknown): RenderControllerModel {
  const source = isObject(controller) ? controller : {}
  const declared = isObject(source.arrays) ? source.arrays : {}
  const arrays = Object.fromEntries(
    RENDER_CONTROLLER_ARRAY_GROUPS.map(group => {
      const entries = isObject(declared[group]) ? (declared[group] as Record<string, unknown>) : {}
      return [
        group,
        Object.entries(entries).map(([name, list]) => ({
          name,
          entries: (Array.isArray(list) ? list : []).map(text)
        }))
      ]
    })
  ) as Record<RenderControllerArrayGroup, RenderControllerArray[]>
  const colors: RenderControllerModel['colors'] = {}
  for (const key of RENDER_CONTROLLER_COLOR_KEYS) {
    const color = source[key]
    if (isObject(color))
      colors[key] = {
        r: text(color.r) || '0',
        g: text(color.g) || '0',
        b: text(color.b) || '0',
        a: text(color.a) || '0'
      }
  }
  const uv = isObject(source.uv_anim) ? source.uv_anim : null
  const flags: RenderControllerModel['flags'] = {}
  for (const flag of ['ignore_lighting', 'filter_lighting'] as const)
    if (typeof source[flag] === 'boolean') flags[flag] = source[flag] as boolean
  return {
    id,
    geometry: source.geometry === undefined ? null : text(source.geometry),
    textures: (Array.isArray(source.textures) ? source.textures : []).map(text),
    arrays,
    materials: rules(source.materials),
    partVisibility: rules(source.part_visibility),
    colors,
    uvAnim: uv ? { offset: pair(uv.offset, '0'), scale: pair(uv.scale, '1') } : null,
    lightColorMultiplier:
      source.light_color_multiplier === undefined ? null : text(source.light_color_multiplier),
    flags
  }
}

// Match quoted text as a unit. A leading dot after a group or index
// belongs to a property path, even if the property is named Array.
function renameArrayReads(expression: string, from: string, to: string) {
  const name = 'array.' + from.toLowerCase()
  return expression.replace(
    /'(?:[^'\\]|\\.)*(?:'|$)|"(?:[^"\\]|\\.)*(?:"|$)|(?:\.\s*)?\w+(?:\s*\.\s*\w+)*/gs,
    token => {
      const reference = token.replace(/\s+/g, '').toLowerCase()
      if (reference !== name && reference !== name + '.length') return token
      return token.replace(/(\.\s*)\w+/, (_, dot) => dot + to)
    }
  )
}

/** The renderer gives each resource picker access to its own array group. */
export function renderResourcePointers(
  value: unknown,
  pointer: string,
  group: RenderControllerArrayGroup,
  includeArrayEntries = false
) {
  const found: string[] = []
  if (!isObject(value)) return found
  const add = (entry: unknown, at: string) => {
    if (typeof entry === 'string') found.push(at)
    else if (isMolangExpressionObject(entry)) found.push(childPointer(at, 'expression'))
  }
  if (group === 'geometries') add(value.geometry, childPointer(pointer, 'geometry'))
  else {
    const list = value[group]
    if (Array.isArray(list))
      list.forEach((entry, index) => {
        const at = childPointer(childPointer(pointer, group), index)
        if (group === 'textures') add(entry, at)
        else if (isObject(entry))
          for (const [pattern, material] of Object.entries(entry))
            add(material, childPointer(at, pattern))
      })
  }
  if (includeArrayEntries && isObject(value.arrays)) {
    const arrays = value.arrays[group]
    if (isObject(arrays)) {
      const base = childPointer(childPointer(pointer, 'arrays'), group)
      for (const [name, entries] of Object.entries(arrays)) {
        if (!Array.isArray(entries)) continue
        const at = childPointer(base, name)
        entries.forEach((entry, index) => add(entry, childPointer(at, index)))
      }
    }
  }
  return found
}

const controllerPointer = (id: string) => childPointer('/render_controllers', id)

/** Edits of one render controller in a `.render_controllers.json` file. */
export function renderControllerEdits(id: string) {
  const controller = controllerPointer(id)
  const read = (source: Jsonc) => readRenderController(id, jsoncNodeValue(source, controller))
  const exists = (source: Jsonc) => isObject(jsoncNodeValue(source, controller))
  const arrayPointer = (group: RenderControllerArrayGroup, name: string) =>
    childPointer(childPointer(childPointer(controller, 'arrays'), group), name)
  const textures = childPointer(controller, 'textures')

  /** Change the controller only when it is in the file. */
  const on =
    <Args extends unknown[]>(edit: (source: Jsonc, ...args: Args) => Jsonc | null) =>
    (source: Jsonc, ...args: Args): Jsonc | null =>
      exists(source) ? edit(source, ...args) : null

  return {
    read,
    exists,

    /** Draw another geometry; empty text draws the default one again. */
    setGeometry: on((source, expression: string) =>
      putValue(source, controller, ['geometry'], expression.trim() ? expression : undefined)
    ),

    addTexture: on((source, expression: string) =>
      jsoncNodeValue(source, textures) === undefined
        ? appendJsoncObjectProperty(source, controller, 'textures', [expression])
        : appendJsoncArrayItem(source, textures, expression)
    ),
    setTexture: on((source, index: number, expression: string) =>
      index < 0 || index >= jsoncArrayLength(source, textures)
        ? null
        : replaceJsoncValue(source, childPointer(textures, index), expression)
    ),
    removeTexture: on((source, index: number) =>
      removeJsoncNode(source, childPointer(textures, index))
    ),
    moveTexture: on((source, from: number, to: number) => moveItem(source, textures, from, to)),

    /** Declare an array (`Array.skins`); the name gets `Array.` when it lacks it. */
    addArray: on(
      (source, group: RenderControllerArrayGroup, name: string, entries: string[] = []) => {
        const key = arrayName(name)
        if (!key || arrayNames(read(source)).some(existing => sameName(existing, key))) return null
        return putValue(source, controller, ['arrays', group, key], entries)
      }
    ),
    /** Rename an array and every expression of the controller that reads it. */
    renameArray: on((source, group: RenderControllerArrayGroup, from: string, to: string) => {
      const key = arrayName(to)
      if (!key || sameName(from, key)) return source
      // Arrays share one namespace across groups: `Array.skins` names one array.
      const names = arrayNames(read(source))
      if (
        names.some(name => name !== from && sameName(name.trim(), key)) ||
        names.filter(name => sameName(name.trim(), from.trim())).length !== 1
      )
        return null
      let next: Jsonc | null = renameJsoncProperty(source, arrayPointer(group, from), key)
      if (!next) return null
      const previous = /^array\.(\w+)$/i.exec(from.trim())?.[1]
      if (!previous || sameName(from.trim(), key)) return next
      for (const pointer of renderResourcePointers(
        jsoncNodeValue(next, controller),
        controller,
        group
      )) {
        const value = jsoncNodeValue(next, pointer) as string
        const renamed = renameArrayReads(value, previous, key.slice(6))
        if (renamed === value) continue
        next = replaceJsoncValue(next, pointer, renamed)
        if (!next) return null
      }
      return next
    }),
    removeArray: on((source, group: RenderControllerArrayGroup, name: string) => {
      const next = removeJsoncNode(source, arrayPointer(group, name))
      if (!next) return null
      // The last array of a group leaves no empty group behind, nor an empty `arrays`.
      const groupPointer = childPointer(childPointer(controller, 'arrays'), group)
      const tidy = jsoncObjectKeys(next, groupPointer).length
        ? next
        : removeJsoncNode(next, groupPointer)
      const arrays = childPointer(controller, 'arrays')
      return tidy && !jsoncObjectKeys(tidy, arrays).length ? removeJsoncNode(tidy, arrays) : tidy
    }),
    addArrayEntry: on((source, group: RenderControllerArrayGroup, name: string, entry: string) =>
      appendJsoncArrayItem(source, arrayPointer(group, name), entry)
    ),
    removeArrayEntry: on((source, group: RenderControllerArrayGroup, name: string, index: number) =>
      removeJsoncNode(source, childPointer(arrayPointer(group, name), index))
    ),
    moveArrayEntry: on(
      (source, group: RenderControllerArrayGroup, name: string, from: number, to: number) =>
        moveItem(source, arrayPointer(group, name), from, to)
    ),

    /**
     * The `materials` or `part_visibility` rules, applied in order: a later
     * rule wins over an earlier one matching the same bone.
     */
    rules: (key: RenderControllerRuleKey): BoneRuleEdits => {
      const list = arrayBoneRules(controller, key, { literal: key === 'part_visibility' })
      return {
        ...list,
        add: on(list.add),
        setPattern: on(list.setPattern),
        setValue: on(list.setValue),
        remove: on(list.remove),
        move: on(list.move)
      }
    },

    /** Set a tint; null removes it. */
    setColor: on((source, key: RenderControllerColorKey, color: RenderControllerColor | null) =>
      putValue(
        source,
        controller,
        [key],
        color
          ? {
              r: fieldLiteral(color.r),
              g: fieldLiteral(color.g),
              b: fieldLiteral(color.b),
              a: fieldLiteral(color.a)
            }
          : undefined
      )
    ),
    setUvAnim: on((source, uv: RenderControllerUvAnim | null) =>
      putValue(
        source,
        controller,
        ['uv_anim'],
        uv
          ? {
              offset: uv.offset.map(fieldLiteral),
              scale: uv.scale.map(fieldLiteral)
            }
          : undefined
      )
    ),
    setLightColorMultiplier: on((source, expression: string | null) =>
      putValue(
        source,
        controller,
        ['light_color_multiplier'],
        expression?.trim() ? fieldLiteral(expression) : undefined
      )
    ),
    /** Set a lighting flag; null removes it (the game reads false). */
    setFlag: on((source, flag: RenderControllerFlag, value: boolean | null) =>
      putValue(source, controller, [flag], value ?? undefined)
    )
  }
}

export type RenderControllerEdits = ReturnType<typeof renderControllerEdits>

const arrayNames = (model: RenderControllerModel) =>
  RENDER_CONTROLLER_ARRAY_GROUPS.flatMap(group => model.arrays[group].map(array => array.name))
const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

/** `skins` or `Array.skins` → `Array.skins`; null when it cannot name an array. */
export function arrayName(name: string): string | null {
  const trimmed = name.trim()
  const short = /^array\./i.test(trimmed) ? trimmed.slice(6) : trimmed
  return /^\w+$/.test(short) ? `Array.${short}` : null
}

/**
 * Copy a render controller as `to` into the same file, after the others.
 * Null when `to` is taken or `from` is not in the file.
 */
export function duplicateRenderController(source: Jsonc, from: string, to: string): Jsonc | null {
  const value = jsoncNodeValue(source, controllerPointer(from))
  if (!isObject(value) || jsoncNodeValue(source, controllerPointer(to)) !== undefined) return null
  return appendJsoncObjectProperty(source, '/render_controllers', to, value)
}

/** A new `.render_controllers.json` file holding the given controllers. */
export function renderControllerFile(controllers: Record<string, unknown>): string {
  return `${JSON.stringify({ format_version: '1.8.0', render_controllers: controllers }, null, 2)}\n`
}
