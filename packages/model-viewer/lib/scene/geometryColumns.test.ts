import { expect, it } from 'vite-plus/test'
import { BedrockModelInstance } from './BedrockModelInstance'
import { compileBedrockGeometry } from '../core/geometryCompiler'
import type { IGeoSchema } from '../Schema/Model'
import { EntityDrawList } from './entityDrawList'
import { createEntityTextureMaterial } from '../entityTextureMaterial'
import { BufferAttribute, MeshBasicMaterial, Raycaster, Vector3 } from '@salplabs/scene'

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
    } as import('@salplabs/scene').Intersection)?.cube
  ).toBe(1)
})

it('keeps normalized box endpoints through picking and patches and exits on a rotated cube', () => {
  const source = boxes(0)
  const cubes = source.bones![0]!.cubes!
  cubes.push(...boxes(16).bones![0]!.cubes!)
  cubes[1]!.mirror = true
  cubes[2]!.inflate = 0.125
  const instance = new BedrockModelInstance(source, resolve)
  const mesh = instance.renderMeshes[0]!
  const list = new EntityDrawList(true)
  const draw = () => list.collect(mesh, new Float32Array(16))[0]!.mesh
  const packed = draw().boxes!
  expect(packed.byteLength).toBe(32 * 128)
  const ray = new Raycaster(new Vector3(-0.5, 2.5, 10), new Vector3(0, 0, -1))
  expect(ray.intersectObjects([mesh], false)[0]!.uv).toBeDefined()
  cubes[1]!.uv = [-4, 17]
  instance.updateGeometry(source, [{ kind: 'cube-uv', bone: 'a', cube: 1 }])
  expect(draw().boxes).toBe(packed)
  const { uvs, positions } = compileBedrockGeometry(source)
  for (let i = 0; i < 32; i++) {
    expect(packed.slice(i * 32, i * 32 + 3)).toEqual(positions.slice(i * 72 + 6, i * 72 + 9))
    expect(packed.slice(i * 32 + 4, i * 32 + 7)).toEqual(positions.slice(i * 72 + 12, i * 72 + 15))
    for (let k = 0; k < 6; k++) {
      const d = i * 32 + 8 + k * 4,
        v = i * 48 + k * 8
      expect(packed.slice(d, d + 4)).toEqual(
        new Float32Array([
          uvs[v]! / 32,
          1 - uvs[v + 1]! / 16,
          uvs[v + 6]! / 32,
          1 - uvs[v + 7]! / 16
        ])
      )
    }
  }
  cubes[2]!.rotation = [0, 5, 0]
  instance.updateGeometry(source, [{ kind: 'cube-geometry', bone: 'a', cube: 2 }])
  expect(draw().boxes).toBeUndefined()
  expect(draw().uvs).toHaveLength(uvs.length)
  expect(draw().positions).toEqual(compileBedrockGeometry(source).positions)
})

it('promotes compact data to indexed geometry on material splits and exposed UV writes', () => {
  for (const split of [true, false]) {
    const source = boxes(0)
    source.bones![0]!.cubes!.push(...boxes(16).bones![0]!.cubes!)
    let changed = false
    const instance = new BedrockModelInstance(source, (_, face) => ({
      material,
      key: changed && face < 6 ? 'other' : 'base'
    }))
    const mesh = instance.renderMeshes[0]!,
      list = new EntityDrawList(true)
    const draw = () => list.collect(mesh, new Float32Array(16))[0]!.mesh
    expect(draw().boxes).toBeDefined()
    if (split) {
      changed = true
      instance.refreshMaterials([0])
    } else mesh.geometry.getAttribute('uv').array[0] = 42
    expect(draw().boxes).toBeUndefined()
    expect(draw().indices).toBe(mesh.geometry.index!.array)
    if (!split) expect(draw().uvs[0]).toBe(42)
  }
})

it.each(['position', 'normal', 'index', 'rigBone'] as const)(
  'honors direct %s edits even across compiler patches and material rebuilds',
  name => {
    const source = boxes(0)
    source.bones![0]!.cubes!.push(...boxes(16).bones![0]!.cubes!)
    const instance = new BedrockModelInstance(source, resolve)
    const mesh = instance.renderMeshes[0]!
    const list = new EntityDrawList(true)
    const draw = () => list.collect(mesh, new Float32Array(16))[0]!.mesh
    const original = draw()
    expect(original.boxes).toBeDefined()
    const column = name === 'index' ? mesh.geometry.index! : mesh.geometry.getAttribute(name)
    column.array[0] = 1
    column.needsUpdate = true
    const edited = draw()
    expect(edited.boxes).toBeUndefined()
    expect(edited).not.toBe(original)
    source.bones![0]!.cubes![1]!.origin = [9, 0, 0]
    instance.updateGeometry(source, [{ kind: 'cube-geometry', bone: 'a', cube: 1 }])
    expect(draw()).toBe(edited)
    const data = {
      position: edited.positions,
      normal: edited.normals,
      index: edited.indices,
      rigBone: edited.bones
    }
    expect(data[name]).toBe(column.array)
    expect(data[name][0]).toBe(1)
    instance.setMaterialResolver(resolve)
    expect(draw().boxes).toBeUndefined()
  }
)

it.each(['position', 'normal', 'rigBone', 'index'])(
  'uses indexed geometry when a replacement %s wraps the same array',
  name => {
    const source = boxes(0)
    source.bones![0]!.cubes!.push(...boxes(16).bones![0]!.cubes!)
    const instance = new BedrockModelInstance(source, resolve)
    const mesh = instance.renderMeshes[0]!
    const list = new EntityDrawList(true)
    const draw = () => list.collect(mesh, new Float32Array(16))[0]!.mesh
    expect(draw().boxes).toBeDefined()
    const original = name === 'index' ? mesh.geometry.index! : mesh.geometry.getAttribute(name)
    const replacement = new BufferAttribute(original.array, original.itemSize)
    if (name === 'index') mesh.geometry.setIndex(replacement)
    else mesh.geometry.setAttribute(name, replacement)
    replacement.array[0] = 1
    replacement.needsUpdate = true
    expect(draw().boxes).toBeUndefined()
    instance.setMaterialResolver(resolve)
    expect(draw().boxes).toBeUndefined()
  }
)

it('keeps replacement UV attributes and arrays live through local and full edits', () => {
  const source = boxes(0)
  source.bones![0]!.cubes!.push(...boxes(16).bones![0]!.cubes!)
  const instance = new BedrockModelInstance(source, resolve)
  const mesh = instance.renderMeshes[0]!
  const list = new EntityDrawList(true)
  const draw = () => list.collect(mesh, new Float32Array(16))[0]!.mesh
  expect(draw().boxes).toBeDefined()
  const uv = mesh.geometry.getAttribute('uv').clone()
  mesh.geometry.setAttribute('uv', uv)
  expect(draw().uvs).toBe(uv.array)
  for (const local of [true, false]) {
    source.bones![0]!.cubes![0]!.uv = [local ? 4 : 7, 0]
    instance.updateGeometry(source, local ? [{ kind: 'cube-uv', bone: 'a', cube: 0 }] : [])
    expect(draw().uvs[0]).toBe(compileBedrockGeometry(source).uvs[0]! / 32)
  }
  uv.array = uv.array.slice()
  uv.needsUpdate = true
  expect(draw().uvs).toBe(uv.array)
})

it('keeps compiler-owned position and normal revisions packed', () => {
  const source = boxes(0)
  source.bones![0]!.cubes!.push(...boxes(16).bones![0]!.cubes!)
  const instance = new BedrockModelInstance(source, resolve)
  const mesh = instance.renderMeshes[0]!
  const list = new EntityDrawList(true)
  const draw = () => list.collect(mesh, new Float32Array(16))[0]!.mesh
  const packed = draw().boxes!
  for (const sparse of [true, false]) {
    source.bones![0]!.cubes![0]!.origin = [sparse ? 4 : 7, 0, 0]
    instance.updateGeometry(source, sparse ? [{ kind: 'cube-geometry', bone: 'a', cube: 0 }] : [])
    expect(draw().boxes).toBe(packed)
    expect(packed[0]).toBe(instance.data.positions[6])
  }
})

it('withholds the box proof if a finite authored coordinate overflows the device column', () => {
  const source = boxes(0)
  source.bones![0]!.cubes![0]!.origin![0] = 1e40
  const compiled = compileBedrockGeometry(source)
  expect(compiled.positions.some(v => !Number.isFinite(v))).toBe(true)
  expect(compiled.axisBoxes).toBe(false)
})
