import { boxUvSpan } from '@salplabs/model-viewer/core'
import type { GeometryEntry } from './parseGeometry'
import { transformOldModels } from './parseGeometry'

export type Vec3 = [number, number, number]
export type Vec2 = [number, number]

export type FaceName = 'north' | 'south' | 'east' | 'west' | 'up' | 'down'
export type FaceUv = {
  uv?: Vec2
  uv_size?: Vec2
  uv_rotation?: number
  material_instance?: string
  extras?: Record<string, unknown>
  rawValue?: unknown
  rawFields?: Record<string, unknown>
}
export type FaceUvMap = Partial<Record<FaceName, FaceUv>>

export type EditableLocator = {
  offset: Vec3
  rotation?: Vec3
  ignore_inherited_scale?: boolean
  extras?: Record<string, unknown>
  sourceShape?: 'array' | 'object'
  rawValue?: unknown
  rawFields?: Record<string, unknown>
}

export type EditableCube = {
  origin: Vec3
  size: Vec3
  uv: Vec2 | FaceUvMap
  rotation?: Vec3
  pivot?: Vec3
  inflate?: number
  mirror?: boolean
  /** Unknown per-face UV keys are kept separately so they survive editing. */
  uvExtras?: Record<string, unknown>
  extras?: Record<string, unknown>
  rawValue?: unknown
  rawFields?: Record<string, unknown>
}

export type EditableBone = {
  name: string
  parent?: string
  pivot?: Vec3
  rotation?: Vec3
  inflate?: number
  mirror?: boolean
  locators?: Record<string, EditableLocator>
  cubes: EditableCube[]
  extras?: Record<string, unknown>
  rawValue?: unknown
  rawFields?: Record<string, unknown>
}

export type EditableGeometry = {
  description: NonNullable<GeometryEntry['description']>
  descriptionExtras?: Record<string, unknown>
  bones: EditableBone[]
  extras?: Record<string, unknown>
  /** Invalid containers are retained so an unrelated edit cannot erase them. */
  rawDescription?: unknown
  rawDescriptionFields?: Record<string, unknown>
  rawBones?: unknown
  rawValue?: unknown
}

export type GeometryDocument = {
  formatVersion: string
  geometries: EditableGeometry[]
  /** Parsed top-level keys that are not geometry data. */
  extras: Record<string, unknown>
  legacy: boolean
  /** Non-fatal schema/preview warnings for values the editor cannot safely interpret. */
  diagnostics?: string[]
}

export const FACE_NAMES = [
  'north',
  'south',
  'east',
  'west',
  'up',
  'down'
] as const satisfies readonly FaceName[]

function withoutKeys(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const result = { ...value }
  for (const key of keys) delete result[key]
  return result
}

function coordinate(value: unknown): number {
  try {
    return Number(value) || 0
  } catch {
    // Malformed JSON objects can shadow toString. Keep the other axes usable.
    return 0
  }
}

function coordinates3(value: unknown[]): Vec3 {
  return [coordinate(value[0]), coordinate(value[1]), coordinate(value[2])]
}

function vec3(value: unknown, fallback: Vec3): Vec3 {
  return Array.isArray(value) && value.length >= 3 ? coordinates3(value) : [...fallback]
}

function vec2(value: unknown): Vec2 {
  if (!Array.isArray(value)) return [0, 0]
  return [Number.isFinite(value[0]) ? value[0] : 0, Number.isFinite(value[1]) ? value[1] : 0]
}

function faceFromValue(value: unknown): FaceUv {
  if (Array.isArray(value)) return { rawValue: value }
  const face = value as Record<string, unknown>
  const rawFields: Record<string, unknown> = {}
  if (face.uv !== undefined && !isNumericTuple(face.uv, 2)) rawFields.uv = face.uv
  if (face.uv_size !== undefined && !isNumericTuple(face.uv_size, 2))
    rawFields.uv_size = face.uv_size
  if (
    face.uv_rotation !== undefined &&
    (typeof face.uv_rotation !== 'number' || !Number.isFinite(face.uv_rotation))
  )
    rawFields.uv_rotation = face.uv_rotation
  if (face.material_instance !== undefined && typeof face.material_instance !== 'string')
    rawFields.material_instance = face.material_instance
  return {
    ...(isNumericTuple(face.uv, 2) ? { uv: vec2(face.uv) } : {}),
    ...(isNumericTuple(face.uv_size, 2) ? { uv_size: vec2(face.uv_size) } : {}),
    ...(typeof face.uv_rotation === 'number' ? { uv_rotation: face.uv_rotation } : {}),
    ...(typeof face.material_instance === 'string'
      ? { material_instance: face.material_instance }
      : {}),
    extras: withoutKeys(face, ['uv', 'uv_size', 'uv_rotation', 'material_instance']),
    ...(Object.keys(rawFields).length > 0 ? { rawFields } : {})
  }
}

function cubeFromValue(value: unknown): EditableCube {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0], rawValue: value }
  }
  const cube = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const rawFields: Record<string, unknown> = {}
  if (cube.origin !== undefined && !isNumericTuple(cube.origin, 3)) rawFields.origin = cube.origin
  if (cube.size !== undefined && !isNumericTuple(cube.size, 3)) rawFields.size = cube.size
  if (cube.rotation !== undefined && !isNumericTuple(cube.rotation, 3))
    rawFields.rotation = cube.rotation
  if (cube.pivot !== undefined && !isNumericTuple(cube.pivot, 3)) rawFields.pivot = cube.pivot
  if (
    cube.inflate !== undefined &&
    (typeof cube.inflate !== 'number' || !Number.isFinite(cube.inflate))
  )
    rawFields.inflate = cube.inflate
  if (cube.mirror !== undefined && typeof cube.mirror !== 'boolean') rawFields.mirror = cube.mirror
  const uvObject =
    cube.uv && typeof cube.uv === 'object' && !Array.isArray(cube.uv)
      ? (cube.uv as Record<string, unknown>)
      : null
  // Each face retains its own unsupported fields, so the other faces stay editable.
  if (!uvObject && cube.uv !== undefined && !isNumericTuple(cube.uv, 2)) rawFields.uv = cube.uv
  const size = vec3(cube.size, [1, 1, 1])
  const uv: EditableCube['uv'] = uvObject ? {} : vec2(cube.uv)
  const uvExtras = uvObject ? { ...uvObject } : undefined
  if (uvExtras && isFaceUv(uv)) {
    for (const name of FACE_NAMES) {
      const value = uvExtras[name]
      // Null and other non-object entries are not drawn by the renderer.
      if (!value || typeof value !== 'object') continue
      uv[name] = faceFromValue(value)
      delete uvExtras[name]
    }
  }
  return {
    origin: vec3(cube.origin, [0, 0, 0]),
    size,
    uv,
    ...(cube.rotation ? { rotation: vec3(cube.rotation, [0, 0, 0]) } : {}),
    ...(cube.pivot ? { pivot: vec3(cube.pivot, [0, 0, 0]) } : {}),
    ...(typeof cube.inflate === 'number' ? { inflate: cube.inflate } : {}),
    ...(typeof cube.mirror === 'boolean' ? { mirror: cube.mirror } : {}),
    ...(uvExtras && Object.keys(uvExtras).length > 0 ? { uvExtras } : {}),
    extras: withoutKeys(cube, [
      'origin',
      'size',
      'uv',
      'rotation',
      'pivot',
      'inflate',
      'mirror',
      'uvExtras'
    ]),
    ...(Object.keys(rawFields).length > 0 ? { rawFields } : {})
  }
}

function boneFromValue(value: unknown, index: number): EditableBone {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { name: `bone_${index + 1}`, cubes: [], rawValue: value }
  }
  const bone = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const rawFields: Record<string, unknown> = {}
  if (bone.name !== undefined && (typeof bone.name !== 'string' || !bone.name))
    rawFields.name = bone.name
  if (bone.parent !== undefined && typeof bone.parent !== 'string') rawFields.parent = bone.parent
  if (bone.pivot !== undefined && !isNumericTuple(bone.pivot, 3)) rawFields.pivot = bone.pivot
  if (bone.rotation !== undefined && !isNumericTuple(bone.rotation, 3))
    rawFields.rotation = bone.rotation
  if (
    bone.inflate !== undefined &&
    (typeof bone.inflate !== 'number' || !Number.isFinite(bone.inflate))
  )
    rawFields.inflate = bone.inflate
  if (bone.mirror !== undefined && typeof bone.mirror !== 'boolean') rawFields.mirror = bone.mirror
  if (
    bone.locators !== undefined &&
    (!bone.locators || typeof bone.locators !== 'object' || Array.isArray(bone.locators))
  )
    rawFields.locators = bone.locators
  if (bone.cubes !== undefined && !Array.isArray(bone.cubes)) rawFields.cubes = bone.cubes
  const locators =
    bone.locators && typeof bone.locators === 'object' && !Array.isArray(bone.locators)
      ? Object.fromEntries(
          Object.entries(bone.locators).map(([name, locator]) => [name, locatorFromValue(locator)])
        )
      : undefined
  return {
    name: typeof bone.name === 'string' && bone.name ? bone.name : `bone_${index + 1}`,
    ...(typeof bone.parent === 'string' && bone.parent ? { parent: bone.parent } : {}),
    ...(bone.pivot ? { pivot: vec3(bone.pivot, [0, 0, 0]) } : {}),
    ...(bone.rotation ? { rotation: vec3(bone.rotation, [0, 0, 0]) } : {}),
    ...(typeof bone.inflate === 'number' ? { inflate: bone.inflate } : {}),
    ...(typeof bone.mirror === 'boolean' ? { mirror: bone.mirror } : {}),
    ...(locators ? { locators } : {}),
    cubes: Array.isArray(bone.cubes) ? bone.cubes.map(cubeFromValue) : [],
    extras: withoutKeys(bone, [
      'name',
      'parent',
      'pivot',
      'rotation',
      'inflate',
      'mirror',
      'locators',
      'cubes'
    ]),
    ...(Object.keys(rawFields).length > 0 ? { rawFields } : {})
  }
}

function locatorFromValue(value: unknown): EditableLocator {
  if (Array.isArray(value)) {
    return {
      offset: vec3(value, [0, 0, 0]),
      sourceShape: 'array',
      ...(!isNumericTuple(value, 3) ? { rawFields: { offset: value } } : {})
    }
  }
  if (!value || typeof value !== 'object') {
    return { offset: [0, 0, 0], sourceShape: 'object', rawValue: value }
  }
  const locator = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const rawFields: Record<string, unknown> = {}
  if (locator.offset !== undefined && !isNumericTuple(locator.offset, 3))
    rawFields.offset = locator.offset
  if (locator.rotation !== undefined && !isNumericTuple(locator.rotation, 3))
    rawFields.rotation = locator.rotation
  if (
    locator.ignore_inherited_scale !== undefined &&
    typeof locator.ignore_inherited_scale !== 'boolean'
  ) {
    rawFields.ignore_inherited_scale = locator.ignore_inherited_scale
  }
  return {
    offset: vec3(locator.offset, [0, 0, 0]),
    ...(Array.isArray(locator.rotation) && isNumericTuple(locator.rotation.slice(0, 3), 3)
      ? { rotation: vec3(locator.rotation, [0, 0, 0]) }
      : {}),
    ...(typeof locator.ignore_inherited_scale === 'boolean'
      ? { ignore_inherited_scale: locator.ignore_inherited_scale }
      : {}),
    extras: withoutKeys(locator, ['offset', 'rotation', 'ignore_inherited_scale']),
    sourceShape: 'object',
    ...(Object.keys(rawFields).length > 0 ? { rawFields } : {})
  }
}

function isNumericTuple(value: unknown, length: number): boolean {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every(entry => typeof entry === 'number' && Number.isFinite(entry))
  )
}

function isFaceUvValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.entries(value as Record<string, unknown>).every(([face, raw]) => {
    if (!FACE_NAMES.includes(face as FaceName)) return true
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const entry = raw as Record<string, unknown>
    return (
      (entry.uv === undefined || isNumericTuple(entry.uv, 2)) &&
      (entry.uv_size === undefined || isNumericTuple(entry.uv_size, 2)) &&
      (entry.uv_rotation === undefined ||
        (typeof entry.uv_rotation === 'number' && Number.isFinite(entry.uv_rotation))) &&
      (entry.material_instance === undefined || typeof entry.material_instance === 'string')
    )
  })
}

function collectGeometryDiagnostics(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return ['Geometry root must be an object.']
  const source = value as Record<string, unknown>
  const normalized = transformOldModels(source)
  const rawEntries = normalized['minecraft:geometry']
  const diagnostics: string[] = []
  if (!Array.isArray(rawEntries)) {
    diagnostics.push('minecraft:geometry must be an array or object.')
    return diagnostics
  }

  rawEntries.forEach((rawGeometry, geometryIndex) => {
    const geometryPath = `minecraft:geometry[${geometryIndex}]`
    if (!rawGeometry || typeof rawGeometry !== 'object' || Array.isArray(rawGeometry)) {
      diagnostics.push(`${geometryPath} is not an object and cannot be previewed.`)
      return
    }
    const geometry = rawGeometry as Record<string, unknown>
    if (
      geometry.description !== undefined &&
      (!geometry.description ||
        typeof geometry.description !== 'object' ||
        Array.isArray(geometry.description))
    ) {
      diagnostics.push(`${geometryPath}.description must be an object.`)
    }
    const description =
      geometry.description &&
      typeof geometry.description === 'object' &&
      !Array.isArray(geometry.description)
        ? (geometry.description as Record<string, unknown>)
        : {}
    for (const field of [
      'texture_width',
      'texture_height',
      'visible_bounds_width',
      'visible_bounds_height'
    ]) {
      if (
        description[field] !== undefined &&
        (typeof description[field] !== 'number' || !Number.isFinite(description[field] as number))
      ) {
        diagnostics.push(`${geometryPath}.description.${field} must be a finite number.`)
      }
    }
    if (
      description.visible_bounds_offset !== undefined &&
      !isNumericTuple(description.visible_bounds_offset, 3)
    ) {
      diagnostics.push(
        `${geometryPath}.description.visible_bounds_offset must be a numeric [x, y, z] tuple.`
      )
    }
    if (geometry.bones !== undefined && !Array.isArray(geometry.bones)) {
      diagnostics.push(`${geometryPath}.bones must be an array.`)
      return
    }
    const boneObjects = Array.isArray(geometry.bones)
      ? geometry.bones.filter(
          (entry): entry is Record<string, unknown> =>
            !!entry && typeof entry === 'object' && !Array.isArray(entry)
        )
      : []
    const boneNames = new Set(
      boneObjects
        .map(bone => bone.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0)
    )
    const parentByName = new Map<string, string>()
    for (const bone of boneObjects) {
      if (
        typeof bone.name === 'string' &&
        bone.name &&
        typeof bone.parent === 'string' &&
        bone.parent
      ) {
        parentByName.set(bone.name, bone.parent)
        if (!boneNames.has(bone.parent)) {
          diagnostics.push(
            `${geometryPath}.bones.${bone.name}.parent references missing bone "${bone.parent}".`
          )
        }
      }
    }
    for (const [name] of parentByName) {
      const seen = new Set<string>([name])
      let current = parentByName.get(name)
      while (current) {
        if (seen.has(current)) {
          diagnostics.push(`${geometryPath}.bones.${name} participates in a parent cycle.`)
          break
        }
        seen.add(current)
        current = parentByName.get(current)
      }
    }
    for (const [boneIndex, rawBone] of (Array.isArray(geometry.bones)
      ? geometry.bones
      : []
    ).entries()) {
      const bonePath = `${geometryPath}.bones[${boneIndex}]`
      if (!rawBone || typeof rawBone !== 'object' || Array.isArray(rawBone)) {
        diagnostics.push(`${bonePath} is not an object and cannot be edited.`)
        continue
      }
      const bone = rawBone as Record<string, unknown>
      for (const field of ['pivot', 'rotation', 'bind_pose_rotation']) {
        if (bone[field] !== undefined && !isNumericTuple(bone[field], 3)) {
          diagnostics.push(`${bonePath}.${field} must be a numeric [x, y, z] tuple.`)
        }
      }
      if (
        bone.inflate !== undefined &&
        (typeof bone.inflate !== 'number' || !Number.isFinite(bone.inflate as number))
      ) {
        diagnostics.push(`${bonePath}.inflate must be a finite number.`)
      }
      if (bone.mirror !== undefined && typeof bone.mirror !== 'boolean') {
        diagnostics.push(`${bonePath}.mirror must be a boolean.`)
      }
      if (
        bone.locators !== undefined &&
        (!bone.locators || typeof bone.locators !== 'object' || Array.isArray(bone.locators))
      ) {
        diagnostics.push(`${bonePath}.locators must be an object.`)
      } else if (
        bone.locators &&
        typeof bone.locators === 'object' &&
        !Array.isArray(bone.locators)
      ) {
        for (const [locatorName, rawLocator] of Object.entries(
          bone.locators as Record<string, unknown>
        )) {
          const locatorPath = `${bonePath}.locators.${locatorName}`
          if (Array.isArray(rawLocator)) {
            if (!isNumericTuple(rawLocator, 3))
              diagnostics.push(
                `${locatorPath} must be a numeric [x, y, z] tuple or locator object.`
              )
            continue
          }
          if (!rawLocator || typeof rawLocator !== 'object') {
            diagnostics.push(`${locatorPath} must be a numeric [x, y, z] tuple or locator object.`)
            continue
          }
          const locator = rawLocator as Record<string, unknown>
          if (locator.offset !== undefined && !isNumericTuple(locator.offset, 3))
            diagnostics.push(`${locatorPath}.offset must be a numeric [x, y, z] tuple.`)
          if (locator.rotation !== undefined && !isNumericTuple(locator.rotation, 3))
            diagnostics.push(`${locatorPath}.rotation must be a numeric [x, y, z] tuple.`)
          if (
            locator.ignore_inherited_scale !== undefined &&
            typeof locator.ignore_inherited_scale !== 'boolean'
          )
            diagnostics.push(`${locatorPath}.ignore_inherited_scale must be a boolean.`)
        }
      }
      if (bone.poly_mesh && typeof bone.poly_mesh === 'object' && !Array.isArray(bone.poly_mesh)) {
        const polys = (bone.poly_mesh as Record<string, unknown>).polys
        if (polys === 'tri_list' || polys === 'quad_list') {
          diagnostics.push(
            `${bonePath}.poly_mesh uses the legacy ${polys} encoding; it is preserved but previewed read-only.`
          )
        }
      }
      if (bone.texture_meshes !== undefined) {
        diagnostics.push(
          `${bonePath}.texture_meshes is a deprecated mesh field; it is preserved and previewed read-only.`
        )
      }
      if (bone.cubes !== undefined && !Array.isArray(bone.cubes)) {
        diagnostics.push(`${bonePath}.cubes must be an array.`)
        continue
      }
      for (const [cubeIndex, rawCube] of (Array.isArray(bone.cubes) ? bone.cubes : []).entries()) {
        const cubePath = `${bonePath}.cubes[${cubeIndex}]`
        if (!rawCube || typeof rawCube !== 'object' || Array.isArray(rawCube)) {
          diagnostics.push(`${cubePath} is not an object and cannot be edited.`)
          continue
        }
        const cube = rawCube as Record<string, unknown>
        for (const field of ['origin', 'size', 'rotation', 'pivot']) {
          if (cube[field] !== undefined && !isNumericTuple(cube[field], 3)) {
            diagnostics.push(`${cubePath}.${field} must be a numeric [x, y, z] tuple.`)
          }
        }
        if (
          cube.inflate !== undefined &&
          (typeof cube.inflate !== 'number' || !Number.isFinite(cube.inflate as number))
        ) {
          diagnostics.push(`${cubePath}.inflate must be a finite number.`)
        }
        if (cube.mirror !== undefined && typeof cube.mirror !== 'boolean') {
          diagnostics.push(`${cubePath}.mirror must be a boolean.`)
        }
        if (cube.uv !== undefined && !isNumericTuple(cube.uv, 2) && !isFaceUvValue(cube.uv)) {
          diagnostics.push(`${cubePath}.uv must be a numeric [u, v] tuple or per-face UV object.`)
        }
      }
    }
  })
  return diagnostics
}

function geometryFromValue(value: unknown, index: number): EditableGeometry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      description: { identifier: `geometry.model_${index + 1}` },
      bones: [],
      extras: {},
      rawValue: value
    }
  }
  const entry = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const rawDescription =
    entry.description !== undefined &&
    (!entry.description ||
      typeof entry.description !== 'object' ||
      Array.isArray(entry.description))
      ? entry.description
      : undefined
  const description = (
    entry.description && typeof entry.description === 'object' && !Array.isArray(entry.description)
      ? entry.description
      : {}
  ) as Record<string, unknown>
  const rawDescriptionFields: Record<string, unknown> = {}
  for (const field of [
    'texture_width',
    'texture_height',
    'visible_bounds_width',
    'visible_bounds_height',
    'visible_bounds_offset'
  ]) {
    const valid =
      field === 'visible_bounds_offset'
        ? isNumericTuple(description[field], 3)
        : typeof description[field] === 'number' && Number.isFinite(description[field] as number)
    if (description[field] !== undefined && !valid) rawDescriptionFields[field] = description[field]
  }
  if (
    description.identifier !== undefined &&
    (typeof description.identifier !== 'string' || !description.identifier)
  ) {
    rawDescriptionFields.identifier = description.identifier
  }
  return {
    description: {
      identifier:
        typeof description.identifier === 'string'
          ? description.identifier
          : `geometry.model_${index + 1}`,
      ...(typeof description.texture_width === 'number'
        ? { texture_width: description.texture_width }
        : {}),
      ...(typeof description.texture_height === 'number'
        ? { texture_height: description.texture_height }
        : {}),
      ...(typeof description.visible_bounds_width === 'number'
        ? { visible_bounds_width: description.visible_bounds_width }
        : {}),
      ...(typeof description.visible_bounds_height === 'number'
        ? { visible_bounds_height: description.visible_bounds_height }
        : {}),
      ...(Array.isArray(description.visible_bounds_offset)
        ? { visible_bounds_offset: coordinates3(description.visible_bounds_offset) }
        : {})
    },
    descriptionExtras: withoutKeys(description, [
      'identifier',
      'texture_width',
      'texture_height',
      'visible_bounds_width',
      'visible_bounds_height',
      'visible_bounds_offset'
    ]),
    bones: Array.isArray(entry.bones) ? entry.bones.map(boneFromValue) : [],
    extras: withoutKeys(entry, ['description', 'bones']),
    ...(rawDescription !== undefined ? { rawDescription } : {}),
    ...(Object.keys(rawDescriptionFields).length > 0 ? { rawDescriptionFields } : {}),
    ...(entry.bones !== undefined && !Array.isArray(entry.bones) ? { rawBones: entry.bones } : {})
  }
}

export function parseGeometryDocument(value: unknown): GeometryDocument | null {
  if (!value || typeof value !== 'object') return null
  const source = value as Record<string, unknown>
  const modernGeometry = source['minecraft:geometry']
  const legacy = modernGeometry === null || typeof modernGeometry !== 'object'
  const normalized = transformOldModels(source)
  const entries = normalized['minecraft:geometry']
  if (!Array.isArray(entries) || entries.length === 0) return null
  const extras: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(source)) {
    const isEditableLegacyGeometry =
      legacy &&
      key.startsWith('geometry.') &&
      entry != null &&
      typeof entry === 'object' &&
      !Array.isArray(entry)
    if (key !== 'minecraft:geometry' && key !== 'format_version' && !isEditableLegacyGeometry)
      extras[key] = entry
  }
  return {
    // A legacy `geometry.*` document is emitted as modern minecraft:geometry
    // on its first visual edit, so it must also use a modern format version.
    formatVersion: legacy
      ? '1.12.0'
      : typeof source.format_version === 'string'
        ? source.format_version
        : '1.12.0',
    geometries: entries.map(geometryFromValue),
    extras,
    legacy,
    diagnostics: collectGeometryDiagnostics(source)
  }
}

function cubeToValue(cube: EditableCube) {
  if (cube.rawValue !== undefined) return cube.rawValue
  const raw = cube.rawFields ?? {}
  return {
    ...cube.extras,
    origin: raw.origin !== undefined ? raw.origin : cube.origin,
    size: raw.size !== undefined ? raw.size : cube.size,
    uv:
      raw.uv !== undefined
        ? raw.uv
        : isFaceUv(cube.uv)
          ? {
              ...cube.uvExtras,
              ...Object.fromEntries(
                Object.entries(cube.uv).map(([face, value]) => [face, faceToValue(value)])
              )
            }
          : cube.uv,
    ...(raw.rotation !== undefined
      ? { rotation: raw.rotation }
      : cube.rotation
        ? { rotation: cube.rotation }
        : {}),
    ...(raw.pivot !== undefined ? { pivot: raw.pivot } : cube.pivot ? { pivot: cube.pivot } : {}),
    ...(raw.inflate !== undefined
      ? { inflate: raw.inflate }
      : cube.inflate !== undefined
        ? { inflate: cube.inflate }
        : {}),
    ...(raw.mirror !== undefined
      ? { mirror: raw.mirror }
      : cube.mirror !== undefined
        ? { mirror: cube.mirror }
        : {})
  }
}

type RawEditableValue = {
  rawValue?: unknown
  rawFields?: Record<string, unknown>
}

function promoteRawField(value: RawEditableValue, field: string) {
  delete value.rawValue
  if (!value.rawFields) return
  delete value.rawFields[field]
  if (Object.keys(value.rawFields).length === 0) delete value.rawFields
}

/** Mark a geometry description field as explicitly edited. */
export function promoteGeometryDescriptionField(
  geometry: EditableGeometry,
  field: keyof EditableGeometry['description']
) {
  delete geometry.rawValue
  delete geometry.rawDescription
  if (!geometry.rawDescriptionFields) return
  delete geometry.rawDescriptionFields[field]
  if (Object.keys(geometry.rawDescriptionFields).length === 0) delete geometry.rawDescriptionFields
}

/** Promote an invalid geometry bones container before a structural edit. */
export function promoteGeometryBones(geometry: EditableGeometry) {
  delete geometry.rawValue
  delete geometry.rawBones
}

/** Mark a bone field as explicitly edited. */
export function promoteBoneField(bone: EditableBone, field: keyof EditableBone) {
  promoteRawField(bone, String(field))
}

/** Mark a cube field as explicitly edited. */
export function promoteCubeField(cube: EditableCube, field: keyof EditableCube) {
  promoteRawField(cube, String(field))
}

/** Mark a per-face UV field as explicitly edited. */
export function promoteFaceField(face: FaceUv, field: keyof FaceUv) {
  promoteRawField(face, String(field))
}

/** Mark a locator field as explicitly edited. */
export function promoteLocatorField(locator: EditableLocator, field: keyof EditableLocator) {
  promoteRawField(locator, String(field))
}

function faceToValue(face: FaceUv | undefined) {
  if (!face) return face
  if (face.rawValue !== undefined) return face.rawValue
  return {
    ...face.extras,
    ...(face.rawFields ?? {}),
    ...(face.rawFields?.uv === undefined && face.uv ? { uv: face.uv } : {}),
    ...(face.rawFields?.uv_size === undefined && face.uv_size ? { uv_size: face.uv_size } : {}),
    ...(face.rawFields?.uv_rotation === undefined && face.uv_rotation !== undefined
      ? { uv_rotation: face.uv_rotation }
      : {}),
    ...(face.rawFields?.material_instance === undefined && face.material_instance !== undefined
      ? { material_instance: face.material_instance }
      : {})
  }
}

export function boneToValue(bone: EditableBone) {
  if (bone.rawValue !== undefined) return bone.rawValue
  const raw = bone.rawFields ?? {}
  return {
    ...bone.extras,
    ...(raw.name !== undefined ? { name: raw.name } : { name: bone.name }),
    ...(raw.parent !== undefined
      ? { parent: raw.parent }
      : bone.parent
        ? { parent: bone.parent }
        : {}),
    ...(raw.pivot !== undefined ? { pivot: raw.pivot } : bone.pivot ? { pivot: bone.pivot } : {}),
    ...(raw.rotation !== undefined
      ? { rotation: raw.rotation }
      : bone.rotation
        ? { rotation: bone.rotation }
        : {}),
    ...(raw.inflate !== undefined
      ? { inflate: raw.inflate }
      : bone.inflate !== undefined
        ? { inflate: bone.inflate }
        : {}),
    ...(raw.mirror !== undefined
      ? { mirror: raw.mirror }
      : bone.mirror !== undefined
        ? { mirror: bone.mirror }
        : {}),
    ...(raw.locators !== undefined
      ? { locators: raw.locators }
      : bone.locators
        ? {
            locators: Object.fromEntries(
              Object.entries(bone.locators).map(([name, locator]) => [
                name,
                locatorToValue(locator)
              ])
            )
          }
        : {}),
    ...(raw.cubes !== undefined ? { cubes: raw.cubes } : { cubes: bone.cubes.map(cubeToValue) })
  }
}

function locatorToValue(locator: EditableLocator) {
  if (locator.rawValue !== undefined) return locator.rawValue
  const raw = locator.rawFields ?? {}
  if (
    locator.sourceShape === 'array' &&
    !locator.rotation &&
    locator.ignore_inherited_scale === undefined &&
    !Object.keys(locator.extras ?? {}).length &&
    raw.rotation === undefined &&
    raw.ignore_inherited_scale === undefined
  ) {
    return raw.offset !== undefined ? raw.offset : locator.offset
  }
  return {
    ...locator.extras,
    offset: raw.offset !== undefined ? raw.offset : locator.offset,
    ...(raw.rotation !== undefined
      ? { rotation: raw.rotation }
      : locator.rotation
        ? { rotation: locator.rotation }
        : {}),
    ...(raw.ignore_inherited_scale !== undefined
      ? { ignore_inherited_scale: raw.ignore_inherited_scale }
      : locator.ignore_inherited_scale !== undefined
        ? { ignore_inherited_scale: locator.ignore_inherited_scale }
        : {})
  }
}

export function geometryToValue(
  geometry: EditableGeometry,
  boneValue: (bone: EditableBone, index: number) => unknown = boneToValue
): unknown {
  return geometry.rawValue !== undefined
    ? geometry.rawValue
    : {
        ...geometry.extras,
        description:
          geometry.rawDescription !== undefined
            ? geometry.rawDescription
            : {
                ...geometry.descriptionExtras,
                ...geometry.description,
                ...geometry.rawDescriptionFields
              },
        bones: geometry.rawBones !== undefined ? geometry.rawBones : geometry.bones.map(boneValue)
      }
}

export function geometryDocumentValue(
  document: GeometryDocument,
  value: (geometry: EditableGeometry, index: number) => unknown = geometry =>
    geometryToValue(geometry)
) {
  return {
    format_version: document.formatVersion || '1.12.0',
    ...document.extras,
    'minecraft:geometry': document.geometries.map(value)
  }
}
export function serializeGeometryDocument(document: GeometryDocument): string {
  const value = geometryDocumentValue(document)
  return `${JSON.stringify(value, null, 2)}\n`
}

export function cloneGeometryDocument(document: GeometryDocument): GeometryDocument {
  return JSON.parse(JSON.stringify(document)) as GeometryDocument
}

export function isFaceUv(uv: EditableCube['uv']): uv is FaceUvMap {
  return !Array.isArray(uv)
}

export { boxUvSpan }

export function createDefaultCube(): EditableCube {
  return { origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }
}

export function createDefaultBone(index: number): EditableBone {
  return { name: `bone_${index + 1}`, cubes: [] }
}

export function createDefaultLocator(): EditableLocator {
  return { offset: [0, 0, 0], rotation: [0, 0, 0], sourceShape: 'object' }
}
