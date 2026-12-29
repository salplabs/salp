import { expect, it } from 'vite-plus/test'
import { BedrockModelInstance } from './BedrockModelInstance'
import { compileBedrockGeometry } from '../core/geometryCompiler'
import type { IGeoSchema } from '../Schema/Model'
import { EntityDrawList } from './entityDrawList'
import { BufferAttribute, MeshBasicMaterial } from '@salpland/scene'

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
it('restores independent writable columns for CPU access and local edits', () => {
  const source = boxes(10)
  const a = new BedrockModelInstance(source)
  const b = new BedrockModelInstance(boxes(40))
  const mesh = a.renderMeshes[0]!,
    other = b.renderMeshes[0]!
  expect(mesh.packed?.active).toBe(true)
  expect(mesh.packed?.mesh.positions).toBe(other.packed?.mesh.positions)
  expect(mesh.packed!.mesh.instances!.byteLength).toBe(16 * 16)
  const pos = mesh.geometry.getAttribute('position')
  expect(pos.array).toBe(a.data.positions)
  expect(mesh.geometry.getAttribute('normal').array).toBe(a.data.normals)
  expect(mesh.geometry.getAttribute('rigBone').array).toBe(a.data.boneIndices)
  expect(mesh.geometry.getAttribute('uv').count).toBe(16 * 24)
  expect(a.data).toEqual(compileBedrockGeometry(source))
  expect(other.packed?.active).toBe(true)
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
  expect(new BedrockModelInstance(source).renderMeshes[0]!.packed).toBeUndefined()
})

it('respects a replacement index even at revision zero', () => {
  const mesh = new BedrockModelInstance(boxes(0)).renderMeshes[0]!
  const indices = new Uint32Array(mesh.geometry.index!.array).reverse()
  mesh.geometry.setIndex(new BufferAttribute(indices, 1))
  mesh.material = []
  new EntityDrawList().collect(mesh, new Float32Array(16))
  expect(mesh.packed?.active).toBe(false)
})
