import type { Animation } from './animations/animation'
import {
  Bone,
  BufferAttribute,
  BufferGeometry,
  Euler,
  MathUtils,
  Matrix4,
  Quaternion,
  Vector3
} from '@salplabs/scene'
import { type BoneRestPose } from './animations/animator'
import { POLYGON_DIRECTION, type CompiledBedrockGeometry } from './core/types'

/** Sample a detached matrix palette so the ghost pose never changes the live bones. */
export function onionGeometry(
  compiled: CompiledBedrockGeometry,
  bones: ReadonlyMap<string, Bone>,
  sampled: ReturnType<Animation['sampleTransformsAt']>,
  boneNames?: ReadonlySet<string> | null
) {
  const worldMatrices = new Array<Matrix4>(compiled.bones.length)
  const skinMatrices = compiled.bones.map(() => new Matrix4())
  const quaternion = new Quaternion()
  const euler = new Euler(0, 0, 0, 'ZYX')
  const position = new Vector3()
  const scale = new Vector3()

  // The compiler preserves authored order, so a parent can follow its children.
  const pose = (index: number): Matrix4 => {
    const known = worldMatrices[index]
    if (known) return known
    const entry = compiled.bones[index]!
    const parent = entry.parentIndex >= 0 ? pose(entry.parentIndex) : null
    const bone = bones.get(entry.name)
    // The clip composes on the rest pose, as it does live.
    const rest = bone?.userData.restPose as BoneRestPose | undefined
    const defaultPosition =
      rest?.position ?? (bone?.userData.defaultPosition as [number, number, number] | undefined)
    const defaultRotation =
      rest?.rotation ?? (bone?.userData.defaultRotation as [number, number, number] | undefined)
    const transform = sampled.get(entry.name)
    const weight = transform?.weight ?? 1
    position.set(
      (defaultPosition?.[0] ?? bone?.position.x ?? 0) + (transform?.position?.[0] ?? 0) * weight,
      (defaultPosition?.[1] ?? bone?.position.y ?? 0) + (transform?.position?.[1] ?? 0) * weight,
      (defaultPosition?.[2] ?? bone?.position.z ?? 0) + (transform?.position?.[2] ?? 0) * weight
    )
    euler.set(
      (defaultRotation?.[0] ?? bone?.rotation.x ?? 0) +
        MathUtils.degToRad((transform?.rotation?.[0] ?? 0) * weight),
      (defaultRotation?.[1] ?? bone?.rotation.y ?? 0) +
        MathUtils.degToRad((transform?.rotation?.[1] ?? 0) * weight),
      (defaultRotation?.[2] ?? bone?.rotation.z ?? 0) +
        MathUtils.degToRad((transform?.rotation?.[2] ?? 0) * weight),
      'ZYX'
    )
    quaternion.setFromEuler(euler)
    const sampledScale = transform?.scale
    const restScale = rest?.scale ?? [1, 1, 1]
    scale.set(
      restScale[0] + ((sampledScale?.[0] ?? 1) - 1) * weight,
      restScale[1] + ((sampledScale?.[1] ?? 1) - 1) * weight,
      restScale[2] + ((sampledScale?.[2] ?? 1) - 1) * weight
    )
    const world = new Matrix4().compose(position, quaternion, scale)
    if (parent) world.premultiply(parent)
    worldMatrices[index] = world
    skinMatrices[index]!.multiplyMatrices(world, new Matrix4().fromArray(entry.inverseBindMatrix))
    return world
  }
  for (let index = 0; index < compiled.bones.length; index++) pose(index)

  const linePositions: number[] = []
  const transformed = new Vector3()
  const appendEdge = (a: number, b: number, boneIndex: number) => {
    const matrix = skinMatrices[boneIndex]!
    for (const vertex of [a, b]) {
      transformed.fromArray(compiled.positions, vertex * 3).applyMatrix4(matrix)
      linePositions.push(transformed.x, transformed.y, transformed.z)
    }
  }
  const { faces } = compiled
  for (let face = 0; face < faces.count; face++) {
    const bone = faces.bone[face]!
    if (boneNames && !boneNames.has(compiled.bones[bone]!.name)) continue
    if (faces.direction[face] !== POLYGON_DIRECTION) {
      const start = faces.vertexStart[face]!
      appendEdge(start, start + 1, bone)
      appendEdge(start + 1, start + 3, bone)
      appendEdge(start + 3, start + 2, bone)
      appendEdge(start + 2, start, bone)
      continue
    }
    const end = faces.indexStart[face]! + faces.indexCount[face]!
    for (let offset = faces.indexStart[face]!; offset < end; offset += 3) {
      const a = compiled.indices[offset]
      const b = compiled.indices[offset + 1]
      const c = compiled.indices[offset + 2]
      if (a == null || b == null || c == null) continue
      appendEdge(a, b, bone)
      appendEdge(b, c, bone)
      appendEdge(c, a, bone)
    }
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(linePositions), 3))
  return geometry
}
