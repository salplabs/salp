// Unwrap a Blockbench project (`.bbmodel`) into the Bedrock files it stands
// for: one geometry, its embedded textures and its animations.
//
// The conversion follows Blockbench's own Bedrock codec, so a model unwrapped
// here matches what "Export Bedrock Geometry" and "Export Animations" write.
// The build loader and the app's Unwrap action share this module, so a model
// unwrapped once is the same model the build produced before.
//
// A project inside a resource pack's `models` folder lands beside it:
//
//   RP/models/entity/cow.bbmodel
//     -> RP/models/entity/cow.geo.json
//     -> RP/textures/entity/<texture name>.png
//     -> RP/animations/entity/cow.animation.json
//
// Not converted: mesh elements, which Bedrock geometry cannot hold, and the
// curve of a Bezier keyframe, which is written as its end values.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }
type Vector = [number, number, number]

/** A file the project unwraps to, at a project-relative path. */
export type UnwrappedFile = { path: string; content: string | Uint8Array }

export type UnwrapOptions = {
  /** Write embedded textures. Defaults to `true`. */
  textures?: boolean
  /** Write animations. Defaults to `true`. */
  animations?: boolean
}

/** Where a `.bbmodel` at `path` unwraps to, without reading it. */
export function unwrapTargets(path: string) {
  const parts = path.split('/')
  const file = parts.pop() ?? ''
  const models = parts.lastIndexOf('models')
  if (models === -1 || !file.toLowerCase().endsWith('.bbmodel')) {
    throw new Error(
      `${path}: put Blockbench projects in a resource pack's models folder, such as RP/models/entity/${file || 'model.bbmodel'}`
    )
  }
  const name = file.slice(0, -'.bbmodel'.length)
  const root = parts.slice(0, models)
  const folder = parts.slice(models + 1)
  const at = (kind: string, leaf: string) => [...root, kind, ...folder, leaf].join('/')
  return {
    name,
    geometry: at('models', `${name}.geo.json`),
    animations: at('animations', `${name}.animation.json`),
    texture: (leaf: string) => at('textures', leaf)
  }
}

/** Convert the Blockbench project at `path` with `source` text. */
export function unwrapBBModel(
  path: string,
  source: string,
  options: UnwrapOptions = {}
): UnwrappedFile[] {
  const targets = unwrapTargets(path)
  let project: JsonObject
  try {
    const parsed = JSON.parse(source) as Json
    if (!isObject(parsed) || !isObject(parsed.meta)) throw new Error('missing meta')
    project = parsed
  } catch (cause) {
    throw new Error(`${path} is not a Blockbench project: ${message(cause)}`)
  }
  const files: UnwrappedFile[] = []
  const geometry = compileGeometry(project, targets.name)
  if (geometry) files.push({ path: targets.geometry, content: stringify(geometry) })
  if (options.textures !== false) {
    for (const texture of compileTextures(project)) {
      files.push({ path: targets.texture(texture.file), content: texture.bytes })
    }
  }
  if (options.animations !== false) {
    const animations = compileAnimations(project)
    if (animations) files.push({ path: targets.animations, content: stringify(animations) })
  }
  return files
}

type Group = JsonObject & { children: Json[] }
type Bone = { group: Group; parent: Group | null }

function compileGeometry(project: JsonObject, name: string): JsonObject | null {
  const elements = new Map<string, JsonObject>()
  for (const element of array(project.elements)) {
    if (isObject(element) && typeof element.uuid === 'string') elements.set(element.uuid, element)
  }
  const outliner = array(project.outliner)
  if (!elements.size && !outliner.length) return null
  // Format 5 keeps group properties in `groups`; older files inline them.
  const saved = new Map<string, JsonObject>()
  for (const group of array(project.groups)) {
    if (isObject(group) && typeof group.uuid === 'string') saved.set(group.uuid, group)
  }
  const meta = project.meta as JsonObject
  const boxUv = meta.box_uv === true
  const bones: Bone[] = []
  const visit = (nodes: Json[], parent: Group | null) => {
    for (const node of nodes) {
      if (!isObject(node)) continue
      const group = {
        ...(typeof node.uuid === 'string' ? saved.get(node.uuid) : undefined),
        ...node,
        children: array(node.children)
      } as Group
      bones.push({ group, parent })
      visit(group.children, group)
    }
  }
  // Blockbench exports loose elements in a `bb_main` bone that poses nothing.
  const main: Group = {
    name: 'bb_main',
    children: outliner.filter(node => typeof node === 'string')
  }
  if (main.children.length) bones.push({ group: main, parent: null })
  visit(outliner, null)

  const exports = (node: Json): boolean => {
    if (typeof node === 'string') return elements.get(node)?.export !== false
    return isObject(node) && array(node.children).some(exports)
  }
  let formatVersion = '1.12.0'
  const compiled: JsonObject[] = []
  const parents = new Map(bones.map(({ group, parent }) => [group, parent]))
  const placed: PlacedCube[] = []
  for (const { group, parent } of bones) {
    if (group.export === false && !group.children.some(exports)) continue
    const bone: JsonObject = { name: text(group.name, 'bone') }
    if (parent) bone.parent = text(parent.name, 'bone')
    bone.pivot = flipX(vector(group.origin))
    const rotation = vector(group.rotation)
    if (!zero(rotation)) bone.rotation = [-rotation[0], -rotation[1], rotation[2]]
    if (typeof group.bedrock_binding === 'string' && group.bedrock_binding) {
      bone.binding = group.bedrock_binding
      formatVersion = later(formatVersion, '1.16.0')
    }
    if (group.reset === true) bone.reset = true
    if (group.mirror_uv === true && boxUv) bone.mirror = true
    if (typeof group.material === 'string' && group.material) bone.material = group.material

    const cubes: JsonObject[] = []
    const locators: JsonObject = {}
    for (const child of group.children) {
      const element = typeof child === 'string' ? elements.get(child) : undefined
      if (!element || element.export === false) continue
      const type = element.type ?? 'cube'
      if (type === 'cube') {
        const cube = compileCube(
          element,
          bone,
          typeof element.box_uv === 'boolean' ? element.box_uv : boxUv
        )
        if (cube.rotatedFaces) formatVersion = later(formatVersion, '1.21.0')
        cubes.push(cube.json)
        const ancestors: Group[] = []
        for (let at: Group | null | undefined = group; at && at !== main; at = parents.get(at))
          ancestors.push(at)
        placed.push({ element, ancestors })
      } else if (type === 'locator' || type === 'null_object') {
        const key = (type === 'null_object' ? '_null_' : '') + text(element.name, type)
        locators[key] = compileLocator(element, type === 'locator')
      }
    }
    if (cubes.length) bone.cubes = cubes
    if (Object.keys(locators).length) bone.locators = locators
    compiled.push(bone)
  }

  const resolution = isObject(project.resolution) ? project.resolution : {}
  const description: JsonObject = {
    identifier: `geometry.${text(project.model_identifier, '') || text(project.geometry_name, '') || name}`,
    texture_width: number(resolution.width) || 16,
    texture_height: number(resolution.height) || 16
  }
  const model: JsonObject = { description }
  if (compiled.length) {
    const [width, height, offset] = visibleBox(project, placed)
    description.visible_bounds_width = width
    description.visible_bounds_height = height
    description.visible_bounds_offset = [0, offset, 0]
    model.bones = compiled
  }
  return { format_version: formatVersion, 'minecraft:geometry': [model] }
}

type PlacedCube = { element: JsonObject; ancestors: Group[] }

/**
 * Blockbench's `calculateVisibleBox`: the bounds of every exported cube as
 * posed (inflated, then rotated about its origin and each parent bone's),
 * grown to at least the box the project saved. Blockbench measures after
 * shifting the model by 8 pixels on every axis; matching that keeps these
 * bounds identical to its export.
 */
function visibleBox(project: JsonObject, cubes: PlacedCube[]): Vector {
  const saved = array(project.visible_box)
  const [savedWidth, savedHeight, savedOffset] = saved.length
    ? vector(saved)
    : ([1, 1, 0] as Vector)
  const min: Vector = [Infinity, Infinity, Infinity]
  const max: Vector = [-Infinity, -Infinity, -Infinity]
  for (const { element, ancestors } of cubes) {
    const from = vector(element.from)
    const to = vector(element.to)
    const inflate = number(element.inflate)
    const stretch = array(element.stretch).length ? vector(element.stretch) : ([1, 1, 1] as Vector)
    const half = [0, 1, 2].map(axis => (to[axis]! - from[axis]!) / 2)
    const low = [0, 1, 2].map(
      axis => from[axis]! + half[axis]! - (half[axis]! + inflate) * stretch[axis]!
    )
    const high = [0, 1, 2].map(
      axis => from[axis]! + half[axis]! + (half[axis]! + inflate) * stretch[axis]!
    )
    for (let corner = 0; corner < 8; corner++) {
      let point: Vector = [0, 1, 2].map(axis =>
        corner & (1 << axis) ? high[axis]! : low[axis]!
      ) as Vector
      point = rotateAbout(point, vector(element.rotation), vector(element.origin))
      for (const group of ancestors)
        point = rotateAbout(point, vector(group.rotation), vector(group.origin))
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis]!, point[axis]! + 8)
        max[axis] = Math.max(max[axis]!, point[axis]! + 8)
      }
    }
  }
  let radius = Math.max(max[0], max[2], -min[0], -min[2])
  if (!Number.isFinite(radius)) radius = 0
  const width = Math.max(Math.ceil((radius * 2) / 16), savedWidth)
  let bottom = Math.floor(min[1] / 16)
  if (bottom === Infinity) bottom = 0
  bottom = Math.min(bottom, savedOffset - savedHeight / 2)
  const top = Math.max(Math.ceil(max[1] / 16), savedOffset + savedHeight / 2)
  return [width, top - bottom, (top + bottom) / 2]
}

/** Rotate `point` about `pivot` by Euler degrees, X first, then Y, then Z, as Blockbench poses Bedrock models. */
function rotateAbout(point: Vector, rotation: Vector, pivot: Vector): Vector {
  if (zero(rotation)) return point
  let [x, y, z] = [point[0] - pivot[0], point[1] - pivot[1], point[2] - pivot[2]]
  const [a, b, c] = rotation.map(degrees => (degrees * Math.PI) / 180) as Vector
  ;[y, z] = [y * Math.cos(a) - z * Math.sin(a), y * Math.sin(a) + z * Math.cos(a)]
  ;[x, z] = [x * Math.cos(b) + z * Math.sin(b), -x * Math.sin(b) + z * Math.cos(b)]
  ;[x, y] = [x * Math.cos(c) - y * Math.sin(c), x * Math.sin(c) + y * Math.cos(c)]
  return [x + pivot[0], y + pivot[1], z + pivot[2]]
}

function compileCube(element: JsonObject, bone: JsonObject, boxUv: boolean) {
  const from = vector(element.from)
  const to = vector(element.to)
  const size: Vector = [round(to[0] - from[0]), round(to[1] - from[1]), round(to[2] - from[2])]
  const cube: JsonObject = { origin: [round(-(from[0] + size[0])), from[1], from[2]], size }
  const inflate = number(element.inflate)
  if (inflate) cube.inflate = inflate
  const rotation = vector(element.rotation)
  if (!zero(rotation)) {
    cube.pivot = flipX(vector(element.origin))
    cube.rotation = [-rotation[0], -rotation[1], rotation[2]]
  }
  let rotatedFaces = false
  if (boxUv) {
    const offset = array(element.uv_offset)
    cube.uv = [number(offset[0]), number(offset[1])]
    const mirror = element.mirror_uv === true
    if (mirror === (bone.mirror !== true)) cube.mirror = mirror
  } else {
    const faces: JsonObject = {}
    for (const [key, face] of Object.entries(isObject(element.faces) ? element.faces : {})) {
      if (!isObject(face) || face.texture === null) continue
      const uv = array(face.uv).map(number)
      const compiled: JsonObject = {
        uv: [uv[0] ?? 0, uv[1] ?? 0],
        uv_size: [round((uv[2] ?? 0) - (uv[0] ?? 0)), round((uv[3] ?? 0) - (uv[1] ?? 0))]
      }
      const turn = number(face.rotation)
      if (turn) {
        compiled.uv_rotation = turn
        rotatedFaces = true
      }
      if (typeof face.material_name === 'string' && face.material_name) {
        compiled.material_instance = face.material_name
      }
      if (key === 'up' || key === 'down') {
        const [u, v] = compiled.uv as [number, number]
        const [width, height] = compiled.uv_size as [number, number]
        compiled.uv = [round(u + width), round(v + height)]
        compiled.uv_size = [-width, -height]
      }
      faces[key] = compiled
    }
    cube.uv = faces
  }
  return { json: cube, rotatedFaces }
}

function compileLocator(element: JsonObject, rotatable: boolean): Json {
  const offset = flipX(vector(element.position ?? element.from))
  const rotation = vector(element.rotation)
  const keepScale = element.ignore_inherited_scale === true
  if (!(rotatable && !zero(rotation)) && !keepScale) return offset
  const locator: JsonObject = { offset }
  if (rotatable) locator.rotation = [-rotation[0], -rotation[1], rotation[2]]
  if (keepScale) locator.ignore_inherited_scale = true
  return locator
}

const TEXTURE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/tga': 'tga',
  'image/x-tga': 'tga',
  'image/x-targa': 'tga',
  'application/x-tga': 'tga'
}

function compileTextures(project: JsonObject) {
  const textures: { file: string; bytes: Uint8Array }[] = []
  const taken = new Set<string>()
  for (const texture of array(project.textures)) {
    if (!isObject(texture) || typeof texture.source !== 'string') continue
    // Only embedded images: a linked texture is already a file of its own.
    const data = /^data:([^;,]+)?;base64,(.*)$/s.exec(texture.source)
    if (!data) continue
    const extension = TEXTURE_EXTENSIONS[(data[1] ?? 'image/png').toLowerCase()] ?? 'png'
    const stem =
      text(texture.name, 'texture')
        .replace(/\.(png|jpe?g|tga)$/i, '')
        .replace(/[\\/:*?"<>|]+/g, '_')
        .trim() || 'texture'
    let file = `${stem}.${extension}`
    for (let index = 2; taken.has(file.toLowerCase()); index++)
      file = `${stem}_${index}.${extension}`
    taken.add(file.toLowerCase())
    textures.push({ file, bytes: decodeBase64(data[2] ?? '') })
  }
  return textures
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_VALUES = new Int16Array(128).fill(-1)
for (let index = 0; index < BASE64.length; index++) BASE64_VALUES[BASE64.charCodeAt(index)] = index
BASE64_VALUES['-'.charCodeAt(0)] = 62
BASE64_VALUES['_'.charCodeAt(0)] = 63

/** Build hooks have no `atob`, so decode here. */
function decodeBase64(input: string): Uint8Array {
  const bytes = new Uint8Array(Math.floor((input.length * 3) / 4))
  let length = 0
  let buffer = 0
  let bits = 0
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index)
    const value = code < 128 ? (BASE64_VALUES[code] ?? -1) : -1
    if (value < 0) {
      if (code === 61) break // padding
      continue // whitespace and line breaks
    }
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes[length++] = (buffer >> bits) & 0xff
    }
  }
  return bytes.subarray(0, length)
}

type Keyframe = JsonObject & { channel: string; time: number; data_points: JsonObject[] }

const BONE_CHANNELS = ['rotation', 'position', 'scale']
const EFFECT_CHANNELS: [string, string][] = [
  ['sound', 'sound_effects'],
  ['particle', 'particle_effects'],
  ['timeline', 'timeline']
]

function compileAnimations(project: JsonObject): JsonObject | null {
  const animations = array(project.animations).filter(isObject)
  if (!animations.length) return null
  // Format 5 stores keyframes the way Blockbench displays them; Bedrock
  // mirrors position X and rotation X/Y.
  const meta = project.meta as JsonObject
  const mirrored = !older(text(meta.format_version ?? meta.format, '5.0'), '5.0')
  const groupNames = new Map<string, string>()
  for (const group of array(project.groups)) {
    if (isObject(group) && typeof group.uuid === 'string' && typeof group.name === 'string') {
      groupNames.set(group.uuid, group.name)
    }
  }
  const compiled: JsonObject = {}
  for (const animation of animations) {
    compiled[text(animation.name, 'animation')] = compileAnimation(animation, groupNames, mirrored)
  }
  return { format_version: '1.8.0', animations: compiled }
}

function compileAnimation(
  animation: JsonObject,
  groupNames: Map<string, string>,
  mirrored: boolean
): JsonObject {
  const animators = Object.entries(
    isObject(animation.animators) ? animation.animators : {}
  ).flatMap(([uuid, animator]) =>
    isObject(animator) ? [{ uuid, animator, keyframes: keyframesOf(animator) }] : []
  )
  const tag: JsonObject = {}
  if (animation.loop === 'hold') tag.loop = 'hold_on_last_frame'
  else if (animation.loop === 'loop' || maxLength(animation, animators) === 0) tag.loop = true
  const length = number(animation.length)
  if (length) tag.animation_length = round(length, 4)
  if (animation.override === true) tag.override_previous_animation = true
  for (const key of ['anim_time_update', 'blend_weight', 'start_delay', 'loop_delay']) {
    if (key === 'loop_delay' && !tag.loop) continue
    if (animation[key]) tag[key] = molang(animation[key])
  }
  // Bones come before effects, as Blockbench writes them.
  const bones: JsonObject = {}
  tag.bones = bones
  for (const { uuid, animator, keyframes } of animators) {
    if (!keyframes.length && animator.rotation_global !== true) continue
    if (animator.type === 'effect') {
      for (const [channel, key] of EFFECT_CHANNELS) {
        for (const keyframe of sorted(keyframes, channel)) {
          const effects = (tag[key] ??= {}) as JsonObject
          effects[timecode(keyframe.time)] = compileKeyframe(keyframe, keyframes, mirrored)
        }
      }
      continue
    }
    if (animator.type !== undefined && animator.type !== 'bone') continue
    const bone: JsonObject = {}
    bones[groupNames.get(uuid) ?? text(animator.name, uuid)] = bone
    const global = animator.rotation_global === true
    if (global) {
      bone.relative_to = { rotation: 'entity' }
      bone.rotation = [0, 0, 0.01]
    }
    for (const channel of BONE_CHANNELS) {
      const frames = sorted(keyframes, channel)
      if (!frames.length) continue
      const values: JsonObject = {}
      for (const keyframe of frames) {
        const value = compileKeyframe(keyframe, keyframes, mirrored)
        // An entity-relative rotation of exactly zero reads as "unset".
        if (
          global &&
          channel === 'rotation' &&
          Array.isArray(value) &&
          value.every(axis => axis === 0)
        ) {
          ;(value as Json[])[2] = 0.01
        }
        values[timecode(keyframe.time)] = value
      }
      const times = Object.keys(values)
      const first = frames[0] as Keyframe
      if (
        times.length === 1 &&
        first.data_points.length === 1 &&
        first.interpolation !== 'catmullrom'
      ) {
        const only = values[times[0] as string] as Json
        bone[channel] =
          channel === 'scale' && Array.isArray(only) && only.every(axis => axis === only[0])
            ? (only[0] ?? null)
            : only
      } else {
        bone[channel] = values
      }
    }
  }
  if (!Object.keys(bones).length) delete tag.bones
  return tag
}

function keyframesOf(animator: JsonObject): Keyframe[] {
  return array(animator.keyframes).flatMap(keyframe =>
    isObject(keyframe) && typeof keyframe.channel === 'string'
      ? [
          {
            ...keyframe,
            time: number(keyframe.time),
            data_points: array(keyframe.data_points).filter(isObject)
          } as Keyframe
        ]
      : []
  )
}

function sorted(keyframes: Keyframe[], channel: string) {
  return keyframes.filter(keyframe => keyframe.channel === channel).sort((a, b) => a.time - b.time)
}

function maxLength(animation: JsonObject, animators: { keyframes: Keyframe[] }[]) {
  let length = number(animation.length)
  for (const { keyframes } of animators) {
    const ordered = [...keyframes].sort((a, b) => a.time - b.time)
    ordered.forEach((keyframe, index) => {
      // A trailing Catmull-Rom keyframe only shapes the curve.
      if (keyframe.interpolation === 'catmullrom' && index === ordered.length - 1) return
      length = Math.max(length, keyframe.time)
    })
  }
  return length
}

function compileKeyframe(keyframe: Keyframe, all: Keyframe[], mirrored: boolean): Json {
  const channel = keyframe.channel
  if (BONE_CHANNELS.includes(channel)) {
    const point = (index = 0) => transformPoint(keyframe, index, mirrored)
    const previous = all
      .filter(other => other.channel === channel && other.time < keyframe.time)
      .sort((a, b) => b.time - a.time)[0]
    if (keyframe.interpolation === 'catmullrom') {
      const pre =
        (!previous && keyframe.time > 0) || (previous && previous.interpolation !== 'catmullrom')
      return withDefined({
        pre: pre ? point(0) : undefined,
        post: point(pre ? 1 : 0),
        lerp_mode: 'catmullrom'
      })
    }
    if (keyframe.data_points.length > 1) return { pre: point(0), post: point(1) }
    if (previous?.interpolation === 'step') {
      return { pre: transformPoint(previous, 1, mirrored), post: point() }
    }
    return point()
  }
  if (channel === 'timeline') {
    const scripts = keyframe.data_points
      .flatMap(point => (typeof point.script === 'string' ? point.script.split('\n') : []))
      .filter(line => line.replace(/[\n\s;.]+/g, ''))
      .map(line => (/;\s*$/.test(line) || line.startsWith('/') ? line : `${line};`))
    return scripts.length <= 1 ? (scripts[0] ?? null) : scripts
  }
  const effects = keyframe.data_points.flatMap(point => {
    if (!point.effect) return []
    let script =
      typeof point.script === 'string' && point.script.replace(/[\n\s;.]+/g, '')
        ? point.script
        : undefined
    if (script && !script.endsWith(';')) script += ';'
    return [
      withDefined({
        effect: point.effect,
        locator: point.locator || undefined,
        bind_to_actor: point.bind_to_actor === false ? false : undefined,
        pre_effect_script: script
      })
    ]
  })
  return effects.length <= 1 ? (effects[0] ?? null) : effects
}

/** One data point of a transform keyframe, in Bedrock's axes. */
function transformPoint(keyframe: Keyframe, index: number, mirrored: boolean): Json[] {
  const data = keyframe.data_points[Math.min(index, keyframe.data_points.length - 1)]
  let [x, y, z] = [molang(data?.x), molang(data?.y), molang(data?.z)]
  const channel = keyframe.channel
  if (mirrored && (channel === 'position' || channel === 'rotation')) x = invertMolang(x)
  if (mirrored && channel === 'rotation') y = invertMolang(y)
  return [x, y, z]
}

/** Blockbench's `exportMolang`: numbers stay numbers, expressions lose line breaks. */
function molang(value: Json | undefined): number | string {
  if (typeof value === 'number') return value
  if (typeof value !== 'string' || !value.trim()) return 0
  const parsed = Number(value)
  return Number.isNaN(parsed) ? value.replace(/\n/g, '') : parsed
}

function invertMolang(value: number | string): number | string {
  if (typeof value === 'number') return value === 0 ? 0 : -value
  const body = value.trim()
  if (body.includes(';')) {
    // `a = 1; return a;` inverts what it returns.
    // Only broaden matching for a direct final statement. Conditional and
    // nested returns need the Molang parser to identify their boundaries.
    const direct = /(?:^|;\s*)return\b(?![^;]*\breturn\b)[^;?':{}]+;?$/i.test(body)
    return body.replace(
      direct ? /return\b([^;]+);?$/i : /return\s+([^;]+);?\s*$/,
      (_whole, result: string) => `return -(${result.trim()});`
    )
  }
  return body.startsWith('-(') && body.endsWith(')') && balanced(body.slice(2, -1))
    ? body.slice(2, -1)
    : `-(${body})`
}

function balanced(expression: string) {
  let depth = 0
  for (const char of expression) {
    if (char === '(') depth++
    else if (char === ')' && --depth < 0) return false
  }
  return depth === 0
}

function timecode(time: number) {
  const code = String(round(time, 4))
  return code.includes('.') ? code : `${code}.0`
}

function isObject(value: Json | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function array(value: Json | undefined): Json[] {
  return Array.isArray(value) ? value : []
}

function number(value: Json | undefined): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0
  return Number.isFinite(parsed) ? parsed : 0
}

function text(value: Json | undefined, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function vector(value: Json | undefined): Vector {
  const items = array(value)
  return [number(items[0]), number(items[1]), number(items[2])]
}

function flipX([x, y, z]: Vector): Vector {
  return [x === 0 ? 0 : -x, y, z]
}

function zero(vector: Vector) {
  return vector.every(axis => axis === 0)
}

/** Drop the float noise of subtraction, such as `0.30000000000000004`. */
function round(value: number, digits = 6) {
  const scale = 10 ** digits
  const rounded = Math.round(value * scale) / scale
  return rounded === 0 ? 0 : rounded
}

function later(current: string, version: string) {
  return older(current, version) ? version : current
}

function older(version: string, than: string) {
  const a = version.split('.').map(Number)
  const b = than.split('.').map(Number)
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] || 0) - (b[index] || 0)
    if (difference) return difference < 0
  }
  return false
}

function withDefined(value: { [key: string]: Json | undefined }): JsonObject {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined)
  ) as JsonObject
}

function stringify(value: Json) {
  return `${JSON.stringify(value, null, '\t')}\n`
}

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}
