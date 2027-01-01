export const FACE_NAMES = ['north', 'south', 'east', 'west', 'up', 'down'] as const
export type FaceName = (typeof FACE_NAMES)[number]

export function isNumericTuple(value: unknown, length: number): boolean {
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

function checkTransform(
  value: Record<string, unknown>,
  path: string,
  fields: readonly string[],
  diagnostics: string[]
) {
  for (const field of fields) {
    if (value[field] !== undefined && !isNumericTuple(value[field], 3))
      diagnostics.push(`${path}.${field} must be a numeric [x, y, z] tuple.`)
  }
  if (value.inflate !== undefined && !Number.isFinite(value.inflate))
    diagnostics.push(`${path}.inflate must be a finite number.`)
  if (value.mirror !== undefined && typeof value.mirror !== 'boolean')
    diagnostics.push(`${path}.mirror must be a boolean.`)
}

const boneVectors = ['pivot', 'rotation', 'bind_pose_rotation']
const cubeVectors = ['origin', 'size', 'rotation', 'pivot']

export function collectGeometryDiagnostics(rawEntries: readonly unknown[]): string[] {
  const diagnostics: string[] = []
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
      checkTransform(bone, bonePath, boneVectors, diagnostics)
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
        checkTransform(cube, cubePath, cubeVectors, diagnostics)
        if (cube.uv !== undefined && !isNumericTuple(cube.uv, 2) && !isFaceUvValue(cube.uv)) {
          diagnostics.push(`${cubePath}.uv must be a numeric [u, v] tuple or per-face UV object.`)
        }
      }
    }
  })
  return diagnostics
}
