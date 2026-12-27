import type { IBoneSchema, IGeoSchema } from '../Schema/Model'
import { compileBedrockGeometry } from './geometryCompiler'
import { ELEMENT_CUBE, type CompiledBedrockGeometry } from './types'

/**
 * One recompiled cube: its element in `current`, and for each of its faces
 * the face index in `current` (`target`) and in the patch data (`source`).
 * The element's new bounds are the patch data's bounds of `sourceElement`.
 */
export type CompiledCubePatch = {
  elementIndex: number
  sourceElement: number
  faces: { target: number; source: number }[]
}

/** Compile a sparse ancestor closure with the canonical geometry math. */
export function compileCubePatches(
  next: IGeoSchema,
  current: CompiledBedrockGeometry,
  elementIndices: readonly number[]
): { data: CompiledBedrockGeometry; patches: CompiledCubePatch[] } | null {
  if (current.diagnostics.length || next.bones?.length !== current.bones.length) return null
  const requested = new Map<number, number[]>()
  const closure = new Set<number>()
  const { elements } = current
  for (const elementIndex of elementIndices) {
    if (
      elementIndex < 0 ||
      elementIndex >= elements.count ||
      elements.kind[elementIndex] !== ELEMENT_CUBE
    )
      return null
    const boneIndex = elements.bone[elementIndex]!
    let cubes = requested.get(boneIndex)
    if (!cubes) requested.set(boneIndex, (cubes = []))
    cubes.push(elements.cube[elementIndex]!)
    for (let index = boneIndex; index >= 0; index = current.bones[index]!.parentIndex) {
      if (closure.has(index)) break
      closure.add(index)
    }
  }
  const order = [...closure].sort((a, b) => a - b)
  const originals: number[][] = []
  const bones: IBoneSchema[] = []
  for (const index of order) {
    const previous = current.bones[index]!
    const source = next.bones![index]!
    if (
      (source.name ?? `bone_${index}`) !== previous.name ||
      (source.parent ?? null) !==
        (previous.parentIndex < 0 ? null : current.bones[previous.parentIndex]!.name)
    )
      return null
    const cubes = [...(requested.get(index) ?? [])].sort((a, b) => a - b)
    if (cubes.some(cube => !source.cubes?.[cube])) return null
    originals.push(cubes)
    bones.push({
      ...source,
      name: previous.name,
      cubes: cubes.map(cube => source.cubes![cube]!),
      poly_mesh: undefined,
      locators: undefined,
      texture_meshes: undefined
    })
  }
  const partial = compileBedrockGeometry({ description: next.description, bones })
  if (
    partial.diagnostics.length ||
    partial.textureSize.some((value, axis) => value !== current.textureSize[axis]) ||
    !partial.positions.every(Number.isFinite) ||
    !partial.normals.every(Number.isFinite)
  )
    return null
  for (const [index, bone] of partial.bones.entries()) {
    const previous = current.bones[order[index]!]!
    if (
      bone.renderGroupId !== previous.renderGroupId ||
      bone.pivot.some((value, axis) => value !== previous.pivot[axis]) ||
      bone.rotation.some((value, axis) => value !== previous.rotation[axis]) ||
      bone.geometryMatrix.some((value, axis) => value !== previous.geometryMatrix[axis]) ||
      bone.restMatrix.some((value, axis) => value !== previous.restMatrix[axis])
    )
      return null
  }
  const targets = new Map<string, number>()
  for (const index of elementIndices)
    targets.set(`${elements.bone[index]}:${elements.cube[index]}`, index)
  const patches: CompiledCubePatch[] = []
  const { faces } = current
  const sourceFaces = partial.faces
  for (let element = 0; element < partial.elements.count; element++) {
    const sourceBone = partial.elements.bone[element]!
    const sourceCube = partial.elements.cube[element]!
    const elementIndex = targets.get(`${order[sourceBone]}:${originals[sourceBone]![sourceCube]}`)
    if (elementIndex === undefined) return null
    const count = partial.elements.faceCount[element]!
    if (count !== elements.faceCount[elementIndex]) return null
    const patchFaces = []
    for (let offset = 0; offset < count; offset++) {
      const source = partial.elements.firstFace[element]! + offset
      const target = elements.firstFace[elementIndex]! + offset
      if (
        sourceFaces.direction[source] !== faces.direction[target] ||
        sourceFaces.vertexCount[source] !== faces.vertexCount[target] ||
        partial.materialInstances[sourceFaces.material[source]!] !==
          current.materialInstances[faces.material[target]!]
      )
        return null
      patchFaces.push({ target, source })
    }
    patches.push({ elementIndex, sourceElement: element, faces: patchFaces })
  }
  return patches.length === targets.size ? { data: partial, patches } : null
}
