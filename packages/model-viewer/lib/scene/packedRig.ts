import { compileTables } from '../core/geometryCompiler'
import type { IGeoSchema } from '../Schema/Model'
import type { EntityMesh } from '@salpland/pyrosome/entity'
import { BufferAttribute, type BufferGeometry } from '@salpland/scene'
import type { CompiledBedrockGeometry } from '../core/types'
import type { RigPose } from './rig'

let staging:
  | Pick<CompiledBedrockGeometry, 'positions' | 'normals' | 'uvs' | 'boneIndices'>
  | undefined
export function compileRig(source: IGeoSchema) {
  const scratch = staging
  staging = undefined
  return compileTables(source, {}, undefined, scratch)
}

type Template = Pick<EntityMesh, 'positions' | 'normals' | 'uvs' | 'bones' | 'indices'>
let last: Template | undefined
function same(a: ArrayLike<number>, b: ArrayLike<number>) {
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

// Only the last immutable template is interned. No source, pose, view or
// material is retained. A different shape starts a separate run.
function intern(t: Template) {
  if (
    last &&
    same(t.positions, last.positions) &&
    same(t.normals, last.normals) &&
    same(t.uvs, last.uvs) &&
    same(t.indices, last.indices)
  )
    return last
  return (last = t)
}

export function packRig(data: CompiledBedrockGeometry, geometry: BufferGeometry, rig: RigPose) {
  if (rig.boneCount !== 1 || data.positions.length < 72 * 4 || data.positions.length % 72) return
  const { positions: p, normals: n, uvs: u, indices: index } = data
  const count = p.length / 72
  if (index.length !== 36 * count) return
  const instances = new Float32Array(count * 4),
    local = p.slice(0, 72)
  for (let k = 0; k < 72; k++) local[k]! -= p[k % 3]!
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) instances[4 * i + k] = p[72 * i + k]!
    instances[4 * i + 3] = -1
    for (let k = 0; k < 72; k++)
      if (
        !Object.is(n[i * 72 + k], n[k]) ||
        !Object.is(p[i * 72 + k], Math.fround(local[k]! + instances[i * 4 + (k % 3)]!))
      )
        return
    for (let k = 0; k < 48; k++) if (!Object.is(u[i * 48 + k], u[k])) return
    for (let k = 0; k < 36; k++)
      if (index[k]! >= 24 || index[i * 36 + k] !== index[k]! + 24 * i) return
  }
  const normalized = u.slice(0, 48)
  for (let k = 0; k < 48; k += 2) {
    normalized[k] = u[k]! / data.textureSize[0]
    normalized[k + 1] = 1 - u[k + 1]! / data.textureSize[1]
  }
  if (count <= 256) staging = { positions: p, normals: n, uvs: u, boneIndices: data.boneIndices }

  const t = intern({
    positions: local,
    normals: n.slice(0, 72),
    uvs: normalized,
    indices: index.slice(0, 36),
    bones: new Uint16Array(24)
  })
  const mesh: EntityMesh = { ...t, instances, visibility: rig.visibility, pose: rig.matrices }
  return defer(data, geometry, mesh, u.slice(0, 48))
}

// Only for a privately compiled source. The first CPU query restores ordinary
// writable columns, including the aliases used by in-place geometry patches.
function defer(
  data: CompiledBedrockGeometry,
  geometry: BufferGeometry,
  mesh: EntityMesh,
  texels: Float32Array
) {
  const packed = { mesh, geometry, index: geometry.index, active: true }
  const attributes = geometry.attributes
  const instances = mesh.instances!
  function restore() {
    if (!packed.active) return
    packed.active = false
    const count = instances.length / 4
    const positions = new Float32Array(count * 72),
      normals = new Float32Array(count * 72),
      uvs = new Float32Array(count * 48),
      normalized = new Float32Array(count * 48),
      boneIndices = new Uint16Array(count * 24)
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < 72; k++)
        positions[i * 72 + k] = mesh.positions[k]! + instances[i * 4 + (k % 3)]!
      normals.set(mesh.normals, i * 72)
      uvs.set(texels, i * 48)
      normalized.set(mesh.uvs, i * 48)
    }
    attributes.position = new BufferAttribute(positions, 3)
    attributes.normal = new BufferAttribute(normals, 3)
    attributes.uv = new BufferAttribute(normalized, 2)
    attributes.rigBone = new BufferAttribute(boneIndices, 1)
    for (const [key, value] of Object.entries({ positions, normals, uvs, boneIndices }))
      define(data, key, value)
    define(geometry, 'attributes', attributes)
  }
  function define(obj: object, key: string, value: unknown) {
    Object.defineProperty(obj, key, { configurable: true, enumerable: true, writable: true, value })
  }
  function lazy(obj: object, key: string) {
    Object.defineProperty(obj, key, {
      configurable: true,
      enumerable: true,
      get() {
        restore()
        return Reflect.get(obj, key)
      },
      set(value) {
        restore()
        define(obj, key, value)
      }
    })
  }
  lazy(geometry, 'attributes')
  for (const field of ['positions', 'normals', 'uvs', 'boneIndices']) lazy(data, field)
  return packed
}
