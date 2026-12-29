import { expect, it } from 'vite-plus/test'
import { RigBatches } from './rigBatches'

it('batches opaque single-bone runs without reordering or losing pose, paint or topology changes', () => {
  const batches = new RigBatches()
  const images = [{ width: 1, height: 1, data: new Uint8Array(4) }]
  const list = Array.from({ length: 16 }, (_, i) => ({
    params: new Float32Array(56),
    first: 0,
    count: 3,
    cull: false,
    mirrored: false,
    blend: false,
    images,
    mesh: {
      positions: new Float32Array(9).fill(i),
      normals: new Float32Array(9),
      uvs: new Float32Array(6),
      bones: new Uint16Array(3),
      indices: new Uint32Array([0, 2, 1]),
      pose: new Float32Array(12),
      visibility: new Uint8Array([255]),
      poseVersion: 0,
      edits: Array.from({ length: 4 }, () => ({ version: 0, updateRanges: [] }))
    }
  }))
  const result = batches.collect(list)
  expect(result).toHaveLength(1)
  const mesh = result[0]!.mesh
  expect(mesh.indices.slice(-3)).toEqual(new Uint32Array([45, 47, 46]))
  expect(mesh.bones[47]).toBe(15)
  const member = list[9]!.mesh
  member.pose[3] = 3
  member.poseVersion++
  member.visibility[0] = 0
  expect(batches.collect(list)[0]!.mesh).toBe(mesh)
  expect(mesh.pose[9 * 12 + 3]).toBe(3)
  expect(mesh.visibility[9]).toBe(0)
  member.positions[0] = 99
  member.edits[0]!.version++
  expect(batches.collect(list)[0]!.mesh.positions[9 * 9]).toBe(99)
  list[8]!.blend = true
  expect(batches.collect(list)[1]).toBe(list[8])
  list[8]!.blend = false
  list[8]!.params[7] = 1
  expect(batches.collect(list)[1]).toBe(list[8])
  list[8]!.params[7] = 0
  list.reverse()
  expect(batches.collect(list)[0]!.mesh.positions[0]).toBe(15)
  expect(batches.collect([])).toHaveLength(0)
})

it('shares translated templates only while every vertex and index matches', () => {
  const batches = new RigBatches()
  const images = [{ width: 1, height: 1, data: new Uint8Array(4) }]
  const list = Array.from({ length: 8 }, (_, i) => ({
    params: new Float32Array(56),
    first: 0,
    count: 36,
    cull: false,
    mirrored: false,
    blend: false,
    images,
    mesh: {
      positions: Float32Array.from({ length: 72 }, (_, k) => k + i),
      normals: new Float32Array(72),
      uvs: new Float32Array(48),
      bones: new Uint16Array(24),
      indices: Uint32Array.from({ length: 36 }, (_, k) => k % 24),
      pose: new Float32Array(12),
      visibility: new Uint8Array([255]),
      poseVersion: 0,
      edits: Array.from({ length: 4 }, () => ({ version: 0, updateRanges: [] }))
    }
  }))
  const mesh = batches.collect(list)[0]!.mesh
  expect(mesh.instances?.slice(-4)).toEqual(new Float32Array([7, 7, 7, -8]))
  expect(mesh.positions.length).toBe(72)
  const member = list[5]!.mesh
  for (const [k, data] of [
    member.positions,
    member.normals,
    member.uvs,
    member.indices
  ].entries()) {
    data[9]!++
    member.edits[k]!.version++
    expect(batches.collect(list)[0]!.mesh.instances).toBeUndefined()
    data[9]!--
    member.edits[k]!.version++
    expect(batches.collect(list)[0]!.mesh.instances).toBeDefined()
  }
})
