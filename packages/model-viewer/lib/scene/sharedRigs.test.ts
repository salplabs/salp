import { expect, it } from 'vite-plus/test'
import { BedrockModelInstance } from './BedrockModelInstance'
import { compileBedrockGeometry } from '../core/geometryCompiler'
import type { IGeoSchema } from '../Schema/Model'
import { EntityDrawList } from './entityDrawList'
import { createEntityTextureMaterial } from '../entityTextureMaterial'
import { RigBatches } from './rigBatches'
import { BufferAttribute, MeshBasicMaterial, Scene } from '@salpland/scene'

function boxes(start: number): IGeoSchema {
  return {
    description: { identifier: 'geometry.repeat', texture_width: 32, texture_height: 16 },
    bones: [
      {
        name: 'a',
        cubes: Array.from({ length: 16 }, (_, i) => ({
          origin: [start + i, 2, 1],
          size: [1, 1, 1],
          uv: [0, 0]
        }))
      }
    ]
  }
}
const material = createEntityTextureMaterial({
  image: { width: 1, height: 1, data: new Uint8Array(4) },
  version: 0
})
const resolve = () => ({ material })
it('retains independent writable columns for CPU access and local edits', () => {
  const source = boxes(10)
  const a = new BedrockModelInstance(source)
  const b = new BedrockModelInstance(boxes(40))
  const mesh = a.renderMeshes[0]!,
    other = b.renderMeshes[0]!
  expect(mesh.geometry).not.toBe(other.geometry)
  const pos = mesh.geometry.getAttribute('position')
  expect(pos.array).toBe(a.data.positions)
  expect(mesh.geometry.getAttribute('normal').array).toBe(a.data.normals)
  expect(mesh.geometry.getAttribute('rigBone').array).toBe(a.data.boneIndices)
  expect(mesh.geometry.getAttribute('uv').count).toBe(16 * 24)
  expect(a.data).toEqual(compileBedrockGeometry(source))
  expect(other.geometry.getAttribute('position').array).toBe(b.data.positions)
  source.bones![0]!.cubes![1]!.origin = [13, 4, 0]
  a.updateGeometry(source, [{ kind: 'cube-geometry', bone: 'a', cube: 1 }])
  expect(pos.array).toBe(a.data.positions)
  expect(a.data.positions).toEqual(compileBedrockGeometry(source).positions)
  expect(b.data.positions).toEqual(compileBedrockGeometry(boxes(40)).positions)
})
it('keeps borrowed columns live across material replacement and skips nonuniform UVs', () => {
  const source = boxes(10),
    compiled = compileBedrockGeometry(source)
  const a = new BedrockModelInstance(compiled)
  const p = compiled.positions
  a.setMaterialResolver(() => ({ material: new MeshBasicMaterial() }))
  expect(a.renderMeshes[0]!.geometry.getAttribute('position').array).toBe(p)
  source.bones![0]!.cubes![6]!.uv = [1, 1]
  const scene = new Scene()
  for (let i = 0; i < 8; i++) scene.add(new BedrockModelInstance(source, resolve).root)
  const draws = new EntityDrawList(true).collect(scene, new Float32Array(16))
  const batch = new RigBatches()
  expect(batch.collect(draws)[0]!.mesh.instances).toBeUndefined()
  for (const draw of draws) draw.mesh.uvs.fill(0)
  const packed = new RigBatches().collect(draws)[0]!.mesh
  expect(packed.instances!.byteLength).toBe(8 * 16 * 16)
  expect(packed.positions.length).toBe(72)
})

it('respects a replacement index even at revision zero', () => {
  const mesh = new BedrockModelInstance(boxes(0), resolve).renderMeshes[0]!
  const indices = new Uint32Array(mesh.geometry.index!.array).reverse()
  mesh.geometry.setIndex(new BufferAttribute(indices, 1))
  expect(new EntityDrawList().collect(mesh, new Float32Array(16))[0]!.mesh.indices).toBe(indices)
})

it('shares multi-bone geometry until an instance edits it and releases the final reference', () => {
  const source = boxes(0)
  source.bones!.push({
    name: 'b',
    parent: 'a',
    cubes: [
      {
        size: [2, 3, 4],
        origin: [1, 2, 3],
        uv: [4, 5],
        mirror: true,
        inflate: 0.1,
        rotation: [0, 20, 0]
      }
    ]
  })
  const pool = new Map()
  const a = new BedrockModelInstance(source, resolve, false, pool)
  const b = new BedrockModelInstance(source, resolve, false, pool)
  const geometry = a.renderMeshes[0]!.geometry
  expect(b.renderMeshes[0]!.geometry).toBe(geometry)
  expect(b.data).toBe(a.data)
  expect(b.boneMap.get('b')).not.toBe(a.boneMap.get('b'))
  const scene = new Scene()
  a.root.position.x = 2
  b.root.position.x = 7
  b.setBoneVisible('b', false)
  scene.add(a.root, b.root)
  scene.updateMatrixWorld(true)
  const list = new EntityDrawList(true)
  const draws = list.collect(scene, new Float32Array(16), true)
  const batch = new RigBatches()
  const runs = batch.collect(draws)
  expect(runs).toHaveLength(1)
  expect(runs[0]!.instanceCount).toBe(2)
  expect(runs[0]!.mesh.visibility).toEqual(new Uint8Array([255, 255, 255, 0]))
  expect(runs[0]!.mesh.pose[48 + 16 + 12]).toBe(2)
  expect(runs[0]!.mesh.pose[48 + 32 + 16 + 12]).toBe(7)
  draws[1]!.blend = true
  const split = batch.collect(draws)
  expect(split).toHaveLength(2)
  expect(split[1]!.startInstance).toBe(1)
  let disposed = 0
  geometry.addEventListener('dispose', () => disposed++)
  const edited = structuredClone(source)
  edited.bones![0]!.cubes![0]!.uv = [10, 4]
  a.updateGeometry(edited, [{ kind: 'cube-uv', bone: 'a', cube: 0 }])
  expect(a.data.uvs).toEqual(compileBedrockGeometry(edited).uvs)
  expect(b.data.uvs).toEqual(compileBedrockGeometry(source).uvs)
  expect(a.renderMeshes[0]!.geometry).not.toBe(geometry)
  expect(disposed).toBe(0)
  b.dispose()
  expect(disposed).toBe(1)
  expect(pool.size).toBe(0)
  a.dispose()
})

it('does not evict a newer pool entry when an old scene closes', () => {
  const pool = new Map()
  const source = boxes(0)
  const old = new BedrockModelInstance(source, resolve, false, pool)
  pool.clear()
  const current = new BedrockModelInstance(source, resolve, false, pool)
  old.dispose()
  const next = new BedrockModelInstance(source, resolve, false, pool)
  expect(next.data).toBe(current.data)
  next.dispose()
  current.dispose()
  expect(pool.size).toBe(0)
})
