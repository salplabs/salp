import {
  appendJsoncArrayItem,
  cloneJson,
  appendJsoncObjectProperty,
  duplicateJsoncNode,
  escapePointerSegment,
  hasJsoncValue,
  jsoncNodeLocations,
  removeJsoncNode,
  removeJsoncProperty,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'
import { parseGeometryDocument } from './geometryEditor'
import {
  isKeyframeMap,
  parseAnimationDocument,
  setBoneKeyframeChannelValue
} from './animationEditor'
import type { Vec3 } from './geometryEditor'

type ModelSourceCommand =
  | { op: 'bone_vector'; bone: string; field: 'pivot' | 'rotation'; value: Vec3 }
  | {
      op: 'cube_vector'
      bone: string
      cube: number
      field: 'origin' | 'size' | 'pivot' | 'rotation'
      value: Vec3
    }
  | { op: 'add_bone'; bone: string; parent?: string; pivot?: Vec3 }
  | { op: 'reparent_bone'; bone: string; parent: string | null }
  | { op: 'add_cube'; bone: string; origin: Vec3; size: Vec3; uv: [number, number] }
  | { op: 'remove_cube' | 'duplicate_cube'; bone: string; cube: number }
  | { op: 'cube_uv'; bone: string; cube: number; value: [number, number] }
  | {
      op: 'face_uv'
      bone: string
      cube: number
      face: 'north' | 'south' | 'east' | 'west' | 'up' | 'down'
      uv: [number, number]
      uv_size: [number, number]
    }
type AnimationSourceCommand = {
  op: 'set_keyframe'
  bone: string
  channel: 'position' | 'rotation' | 'scale'
  time: number
  value: Vec3
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const own = (value: Record<string, unknown>, key: string) =>
  Object.hasOwn(value, key) ? value[key] : undefined
const unsafe = (name: string) => ['__proto__', 'constructor', 'prototype'].includes(name)
function property(source: string, parent: string, key: string, value: unknown): string {
  const pointer = `${parent}/${escapePointerSegment(key)}`
  const next = hasJsoncValue(source, pointer)
    ? replaceJsoncValue(source, pointer, value)
    : appendJsoncObjectProperty(source, parent, key, value)
  if (next === null)
    throw new Error(`Cannot preserve the source at ${pointer}. Nothing was written.`)
  return next
}

/** Reusable canonical geometry commands, patched without rewriting untouched JSONC. */
export function editModelSource(
  source: string,
  parsed: unknown,
  identifier: string,
  commands: readonly ModelSourceCommand[]
): string {
  if (!record(parsed) || !Array.isArray(parsed['minecraft:geometry']))
    throw new Error(
      'Only modern minecraft:geometry documents are supported; legacy conversion is not implicit.'
    )
  const document = parseGeometryDocument(parsed)
  const matches =
    document?.geometries.flatMap((geometry, index) =>
      geometry.description.identifier === identifier ? [index] : []
    ) ?? []
  if (matches.length !== 1)
    throw new Error('Select one unique geometry identifier from InspectModel.')
  const index = matches[0]!
  const geometry = document!.geometries[index]!
  if (
    geometry.rawValue !== undefined ||
    geometry.rawBones !== undefined ||
    geometry.bones.length > 256
  )
    throw new Error('The selected geometry has an unsupported bone container or exceeds 256 bones.')
  let next = source
  const raw = cloneJson(parsed)
  const rawGeometry = (raw['minecraft:geometry'] as Record<string, unknown>[])[index]!
  const rawBones = (rawGeometry.bones ??= []) as Record<string, unknown>[]
  if (!rawBones.every(record)) throw new Error('The bone array contains malformed entries.')
  const patched = (value: string | null) => {
    if (value === null) throw new Error('Cannot preserve the selected source. Nothing was written.')
    return value
  }
  function parentFor(bone: string, parent: string | null | undefined) {
    if (parent == null) return
    const visited = new Set([bone])
    let current: string | undefined = parent
    while (current !== undefined) {
      if (visited.has(current)) throw new Error('Reparenting would create a bone cycle.')
      visited.add(current)
      const matches = rawBones.filter(candidate => candidate.name === current)
      if (matches.length !== 1 || !record(matches[0]))
        throw new Error(`Parent bone ${current} is missing or ambiguous.`)
      const nextParent = matches[0]!.parent
      if (nextParent !== undefined && typeof nextParent !== 'string')
        throw new Error('The parent chain is malformed.')
      current = nextParent as string | undefined
    }
  }
  for (const command of commands) {
    if (unsafe(command.bone)) throw new Error('Unsafe bone name.')
    if (command.op === 'add_bone') {
      if (rawBones.some(bone => bone.name === command.bone) || rawBones.length >= 256)
        throw new Error('Bone names must be unique; at most 256 bones are supported.')
      parentFor(command.bone, command.parent)
      const added = {
        name: command.bone,
        ...(command.parent ? { parent: command.parent } : {}),
        pivot: command.pivot ?? [0, 0, 0],
        cubes: []
      }
      next = hasJsoncValue(next, `/minecraft:geometry/${index}/bones`)
        ? patched(appendJsoncArrayItem(next, `/minecraft:geometry/${index}/bones`, added))
        : property(next, `/minecraft:geometry/${index}`, 'bones', [added])
      rawBones.push(added)
      continue
    }
    const currentGeometry = parseGeometryDocument(raw)!.geometries[index]!
    const matches = currentGeometry.bones.flatMap((bone, index) =>
      bone.name === command.bone ? [index] : []
    )
    if (matches.length !== 1) throw new Error(`Bone ${command.bone} is missing or ambiguous.`)
    const boneIndex = matches[0]!,
      bone = currentGeometry.bones[boneIndex]!
    if (bone.rawValue !== undefined) throw new Error('The selected bone is not editable.')
    let pointer = `/minecraft:geometry/${index}/bones/${boneIndex}`
    const rawBone = rawBones[boneIndex]!
    if (command.op === 'reparent_bone') {
      parentFor(command.bone, command.parent)
      if (command.parent === null) {
        if (Object.hasOwn(rawBone, 'parent'))
          next = patched(removeJsoncProperty(next, `${pointer}/parent`))
        delete rawBone.parent
      } else {
        next = property(next, pointer, 'parent', command.parent)
        rawBone.parent = command.parent
      }
      continue
    }
    if (command.op === 'add_cube') {
      if (bone.rawFields?.cubes !== undefined || bone.cubes.length >= 4096)
        throw new Error('The cube container is malformed or exceeds 4096 cubes.')
      const added = { origin: command.origin, size: command.size, uv: command.uv }
      if (rawBone.cubes === undefined) {
        next = property(next, pointer, 'cubes', [added])
        rawBone.cubes = [added]
      } else {
        next = patched(appendJsoncArrayItem(next, `${pointer}/cubes`, added))
        ;(rawBone.cubes as unknown[]).push(added)
      }
      continue
    }
    if (command.op !== 'bone_vector' && command.op !== 'cube_vector') {
      const cube = bone.cubes[command.cube]
      if (!cube || cube.rawValue !== undefined || bone.rawFields?.cubes !== undefined)
        throw new Error('The selected cube is missing or malformed.')
      const rawCubes = rawBone.cubes as Record<string, unknown>[]
      const rawCube = rawCubes[command.cube]!
      pointer += `/cubes/${command.cube}`
      if (command.op === 'remove_cube') {
        next = patched(removeJsoncNode(next, pointer))
        rawCubes.splice(command.cube, 1)
      } else if (command.op === 'duplicate_cube') {
        if (rawCubes.length >= 4096) throw new Error('At most 4096 cubes per bone are supported.')
        next = patched(duplicateJsoncNode(next, pointer)?.source ?? null)
        rawCubes.push(cloneJson(rawCube))
      } else if (command.op === 'cube_uv') {
        if (record(rawCube.uv))
          throw new Error('Box UV edits do not implicitly convert per-face UV maps.')
        next = property(next, pointer, 'uv', command.value)
        rawCube.uv = command.value
      } else if (command.op === 'face_uv') {
        if (!record(rawCube.uv))
          throw new Error(
            'Face UV edits require an existing per-face UV map; box UV conversion is not implicit.'
          )
        const face = own(rawCube.uv, command.face)
        if (face !== undefined && !record(face))
          throw new Error('The selected UV face is malformed.')
        const value = { ...(record(face) ? face : {}), uv: command.uv, uv_size: command.uv_size }
        if (face === undefined) next = property(next, `${pointer}/uv`, command.face, value)
        else {
          next = property(next, `${pointer}/uv/${command.face}`, 'uv', command.uv)
          next = property(next, `${pointer}/uv/${command.face}`, 'uv_size', command.uv_size)
        }
        rawCube.uv[command.face] = value
      }
      continue
    }
    if (command.op === 'cube_vector') {
      const cube = bone.cubes[command.cube]
      if (!cube || cube.rawValue !== undefined || bone.rawFields?.cubes !== undefined)
        throw new Error('The selected cube is missing or malformed.')
      const rawCube = (rawBone.cubes as Record<string, unknown>[])[command.cube]!
      if (JSON.stringify(rawCube[command.field]) === JSON.stringify(command.value)) continue
      rawCube[command.field] = [...command.value]
      pointer += `/cubes/${command.cube}`
    } else {
      if (
        bone.rawFields?.[command.field] === undefined &&
        JSON.stringify(bone[command.field]) === JSON.stringify(command.value)
      )
        continue
      rawBone[command.field] = [...command.value]
    }
    next = property(next, pointer, command.field, command.value)
  }
  return next
}

/** Reuse canonical keyframe writes, retaining surrounding keys/comments and unrelated clip data. */
export async function editAnimationSource(
  source: string,
  parsed: unknown,
  identifier: string,
  commands: readonly AnimationSourceCommand[]
): Promise<string> {
  if (!record(parsed) || !record(parsed.animations) || !record(own(parsed.animations, identifier)))
    throw new Error('Select an existing animation object.')
  const raw = parsed.animations[identifier] as Record<string, unknown>
  if (
    !record(raw.bones) ||
    Object.keys(raw.bones).some(unsafe) ||
    (raw.animation_length !== undefined &&
      (typeof raw.animation_length !== 'number' || !Number.isFinite(raw.animation_length)))
  )
    throw new Error('The clip has unsupported bones or animation_length.')
  const document = await parseAnimationDocument('', async () => ({ animations: { clip: raw } }))
  let clip = document.animations.clip!
  let next = source
  const base = `/animations/${escapePointerSegment(identifier)}`
  for (const command of commands) {
    const time = Math.round(command.time * 100) / 100
    if (
      !Object.hasOwn(clip.bones, command.bone) ||
      clip.rawBoneValues?.[command.bone] !== undefined
    )
      throw new Error(
        `Bone channel ${command.bone} is missing or malformed; create it explicitly first.`
      )
    const rawBone = raw.bones as Record<string, unknown>
    const rawOwner = rawBone[command.bone]
    const authored = record(rawOwner) ? rawOwner[command.channel] : undefined
    if (
      Array.isArray(authored) &&
      (authored.length !== 3 ||
        authored.some(value => typeof value !== 'number' || !Number.isFinite(value)))
    )
      throw new Error(
        'Constant expression vectors require the animation editor; they are not implicitly converted.'
      )
    const previous = clip.bones[command.bone]![command.channel]
    const map = isKeyframeMap(previous) ? previous : null
    const stamps = map ? Object.keys(map).filter(key => Math.abs(Number(key) - time) < 1e-6) : []
    if (stamps.length > 1 || (stamps[0] !== undefined && record(map![stamps[0]])))
      throw new Error(
        'Ambiguous timestamps and pre/post/Bézier keyframes need the animation editor.'
      )
    if (clip.bones[command.bone]!.editorBezier?.[command.channel])
      throw new Error('Bézier sidecar channels need the animation editor.')
    const parent = `${base}/bones/${escapePointerSegment(command.bone)}`
    const channelPointer = `${parent}/${command.channel}`
    // Source commands canonicalize the edited key. Keep the parsed clip in
    // step with the JSONC rename so later commands address the same property.
    if (map && stamps[0] !== undefined && stamps[0] !== String(time)) {
      const renamed = renameJsoncProperty(
        next,
        `${channelPointer}/${escapePointerSegment(stamps[0])}`,
        String(time)
      )
      if (renamed === null) throw new Error('Cannot preserve the existing timestamp source.')
      next = renamed
      map[String(time)] = map[stamps[0]]!
      delete map[stamps[0]]
    }
    const updated = setBoneKeyframeChannelValue(
      clip,
      command.bone,
      time,
      command.channel,
      command.value,
      { materializeStart: true }
    )
    const updatedChannel = updated.bones[command.bone]![command.channel]
    const written = record(updatedChannel) ? updatedChannel[String(time)] : undefined
    if (
      !record(updatedChannel) ||
      !Array.isArray(written) ||
      !written.every((part, index) => part === command.value[index])
    )
      throw new Error('The canonical animation command could not apply this keyframe.')
    if (!map && record(previous) && time !== 0) {
      // Keep the entire versioned expression, including comments inside it.
      const location = jsoncNodeLocations(next).get(channelPointer)
      if (location?.valueStart === undefined || location.valueEnd === undefined)
        throw new Error('Cannot preserve the existing animation expression.')
      const { valueStart, valueEnd } = location
      next = `${next.slice(0, valueStart)}{"0.0": ${next.slice(valueStart, valueEnd)}}${next.slice(valueEnd)}`
      next = property(next, channelPointer, String(time), written)
    } else if (!map) next = property(next, parent, command.channel, updatedChannel)
    else {
      for (const [stamp, value] of Object.entries(updatedChannel)) {
        if (!Object.hasOwn(map, stamp) || JSON.stringify(map[stamp]) !== JSON.stringify(value))
          next = property(next, channelPointer, stamp, value)
      }
    }
    if (updated.animation_length !== clip.animation_length)
      next = property(next, base, 'animation_length', updated.animation_length)
    clip = updated
  }
  return next
}
