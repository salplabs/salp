import { expect, it } from 'vite-plus/test'
import { BedrockModelInstance } from './BedrockModelInstance'
import { compileBedrockGeometry } from '../core/geometryCompiler'
import type { IGeoSchema } from '../Schema/Model'
import { EntityDrawList } from './entityDrawList'
import { createEntityTextureMaterial } from '../entityTextureMaterial'
import { BufferAttribute, MeshBasicMaterial, Raycaster, Vector3 } from '@salpland/scene'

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
it('keeps borrowed columns live across material replacement', () => {
  const source = boxes(10),
    compiled = compileBedrockGeometry(source)
  const a = new BedrockModelInstance(compiled)
  const p = compiled.positions
  a.setMaterialResolver(() => ({ material: new MeshBasicMaterial() }))
  expect(a.renderMeshes[0]!.geometry.getAttribute('position').array).toBe(p)
})

it('respects a replacement index even at revision zero', () => {
  const mesh = new BedrockModelInstance(boxes(0), resolve).renderMeshes[0]!
  const indices = new Uint32Array(mesh.geometry.index!.array).reverse()
  mesh.geometry.setIndex(new BufferAttribute(indices, 1))
  expect(new EntityDrawList().collect(mesh, new Float32Array(16))[0]!.mesh.indices).toBe(indices)
})

it('borrows ordered quad indices until a material split, without rewriting the source', () => {
  let split = false
  const instance = new BedrockModelInstance(boxes(0), (_, face) => ({
    material,
    key: split && face < 6 ? 'b' : 'a'
  }))
  const index = instance.renderMeshes[0]!.geometry.index!
  const original = instance.data.indices
  const snapshot = original.slice()
  expect(index.array).toBe(original)
  const mesh = instance.renderMeshes[0]!
  mesh.updateMatrixWorld(true)
  const ray = new Raycaster(new Vector3(-0.5, 2.5, 10), new Vector3(0, 0, -1))
  const hit = () => instance.pick(ray.intersectObjects([mesh], false)[0]!)?.cube
  expect(mesh.rayIndex!.faceTriangleStart).toBeUndefined()
  expect(hit()).toBe(0)
  split = true
  instance.refreshMaterials([0])
  expect(mesh.rayIndex!.faceTriangleStart?.[0]).toBe(180)
  expect(hit()).toBe(0)
  expect(index.array).not.toBe(original)
  expect(index.array[0]).toBe(original[36])
  expect(original).toEqual(snapshot)
  expect(
    instance.pick({
      object: instance.renderMeshes[0]!,
      faceIndex: 0
    } as import('@salpland/scene').Intersection)?.cube
  ).toBe(1)
})
