import { FACE_NAMES } from './geometrySchema'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import {
  isFaceUv,
  type FaceUv,
  type EditableCube,
  type EditableBone,
  type EditableGeometry,
  type EditableLocator
} from './geometryEditor'
import type { GeometryEntry } from './parseGeometry'

// The viewer can still read individual axes of a malformed tuple. Pass
// them through so the UV editor and the viewport use the same texels.
export function previewFace(entry: FaceUv) {
  const raw = entry.rawFields
  if (!raw) return entry
  const config = { ...entry, ...raw }
  if (raw.uv_rotation !== undefined) {
    try {
      config.uv_rotation = Number(raw.uv_rotation)
    } catch {
      // Preserve the compiler warning when an object shadows toString.
      config.uv_rotation = Number.NaN
    }
  }
  return config
}

function cubeToSchema(cube: EditableCube) {
  const uv = isFaceUv(cube.uv) ? { ...cube.uvExtras, ...cube.uv } : cube.uv
  if (isFaceUv(uv)) {
    for (const face of FACE_NAMES) {
      const entry = uv[face]
      if (entry?.rawFields) uv[face] = previewFace(entry)
    }
  }
  return {
    ...cube.extras,
    origin: cube.origin,
    size: cube.size,
    uv,
    ...(cube.rotation ? { rotation: cube.rotation } : {}),
    ...(cube.pivot ? { pivot: cube.pivot } : {}),
    ...(cube.inflate !== undefined ? { inflate: cube.inflate } : {}),
    ...(cube.mirror !== undefined ? { mirror: cube.mirror } : {})
  }
}
function boneToSchema(bone: EditableBone, cubes = bone.cubes.map(cubeToSchema)) {
  return {
    ...bone.extras,
    name: bone.name,
    ...(bone.parent ? { parent: bone.parent } : {}),
    ...(bone.pivot ? { pivot: bone.pivot } : {}),
    ...(bone.rotation ? { rotation: bone.rotation } : {}),
    ...(bone.inflate !== undefined ? { inflate: bone.inflate } : {}),
    ...(bone.mirror !== undefined ? { mirror: bone.mirror } : {}),
    ...(bone.locators
      ? {
          locators: Object.fromEntries(
            Object.entries(bone.locators).map(([name, locator]) => [name, locatorToSchema(locator)])
          )
        }
      : {}),
    cubes
  }
}
function locatorToSchema(locator: EditableLocator) {
  if (locator.sourceShape === 'array') return locator.offset
  return {
    ...locator.extras,
    offset: locator.offset,
    ...(locator.rotation ? { rotation: locator.rotation } : {}),
    ...(locator.ignore_inherited_scale !== undefined
      ? { ignore_inherited_scale: locator.ignore_inherited_scale }
      : {})
  }
}

/** Preserve unaffected preview objects between known non-topology edits. */
export function createEditableGeometryPreview() {
  let source: object | null = null
  let preview: GeometryEntry | null = null
  let names = new Map<string, number>()
  return {
    build(
      geometry: EditableGeometry,
      changes: readonly GeometryChange[] = [{ kind: 'topology' }],
      /** What stays the same while copies of the geometry replace each other. */
      identity: object = geometry
    ): GeometryEntry {
      if (
        source !== identity ||
        !preview ||
        names.size !== geometry.bones.length ||
        changes.some(change => change.kind === 'topology' || change.kind === 'bone-hierarchy')
      ) {
        source = identity
        names = new Map(geometry.bones.map((bone, index) => [bone.name, index]))
        preview = {
          ...geometry.extras,
          description: { ...geometry.descriptionExtras, ...geometry.description },
          bones: geometry.bones.map(bone => boneToSchema(bone))
        }
        return preview
      }
      const bones = preview.bones!.slice() as ReturnType<typeof boneToSchema>[]
      for (const change of changes) {
        if (!('bone' in change)) continue
        const index = names.get(change.bone)
        if (index === undefined || geometry.bones[index]?.name !== change.bone) {
          source = null
          return this.build(geometry, undefined, identity)
        }
        const bone = geometry.bones[index]!
        const previous = bones[index]!
        if (change.kind === 'cube-uv' || change.kind === 'cube-geometry') {
          const cube = bone.cubes[change.cube]
          if (!cube || previous.cubes.length !== bone.cubes.length) {
            source = null
            return this.build(geometry, undefined, identity)
          }
          const cubes = previous.cubes.slice()
          cubes[change.cube] = cubeToSchema(cube)
          bones[index] = { ...previous, cubes }
        } else {
          bones[index] = boneToSchema(bone, previous.cubes)
        }
      }
      preview = { ...preview, bones }
      return preview
    }
  }
}
