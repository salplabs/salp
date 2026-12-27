import { describe, expect, it } from 'vitest'
import { BufferAttribute } from 'three'
import {
  createVoxelGeometry,
  updateVoxelGeometry,
  updateVoxelAttribute,
  type VoxelGeometryBuffers
} from './voxelGpuBuffers'

/** Model geometry of `vertices / 4` opaque quads at the origin. */
function buffers(vertices: number): VoxelGeometryBuffers {
  const indices = new Uint32Array((vertices / 4) * 6)
  for (let quad = 0; quad < vertices / 4; quad++)
    indices.set(
      [0, 1, 2, 0, 2, 3].map(corner => quad * 4 + corner),
      quad * 6
    )
  return {
    positions: new Float32Array(vertices * 3),
    normals: new Float32Array(vertices * 3),
    normalsNormalized: false,
    uvs: new Float32Array(vertices * 2),
    colors: new Uint8Array(vertices * 4),
    slots: new Uint16Array(vertices),
    modelUvs: new Uint8Array(vertices),
    indices,
    opaqueCount: indices.length,
    blendedCount: 0
  }
}

describe('voxel GPU buffer updates', () => {
  it('finds dirty spans for aligned, unaligned and partial-word transport views', () => {
    for (let previousOffset = 0; previousOffset < 4; previousOffset++) {
      for (let nextOffset = 0; nextOffset < 4; nextOffset++) {
        for (let length = 0; length < 18; length++) {
          const previous = new Uint8Array(
            new ArrayBuffer(length + previousOffset),
            previousOffset,
            length
          )
          previous.forEach((_, index) => {
            previous[index] = index * 7
          })
          const original = previous.slice()
          const next = new Uint8Array(new ArrayBuffer(length + nextOffset), nextOffset, length)
          next.set(previous)
          const first = Math.floor(length / 3)
          const last = Math.max(first, length - 2)
          if (length) {
            next[first] = next[first]! ^ 1
            if (last !== first) next[last] = next[last]! ^ 1
          }
          const attribute = new BufferAttribute(previous, 1)
          updateVoxelAttribute(attribute, next)
          expect(attribute.array).toEqual(next)
          expect(previous).toEqual(original)
          expect(attribute.updateRanges).toEqual(
            length ? [{ start: first, count: last - first + 1 }] : []
          )
        }
      }
    }
  })

  it('accumulates dirty ranges until a frame uploads them and leaves source arrays intact', () => {
    const source = new Int16Array([0, 1, 2, 3, 4])
    const attribute = new BufferAttribute(source, 1)
    updateVoxelAttribute(attribute, new Int16Array([0, 8, 2, 3, 4]))
    updateVoxelAttribute(attribute, new Int16Array([0, 8, 2, 3, 9]))
    expect(source).toEqual(new Int16Array([0, 1, 2, 3, 4]))
    expect(attribute.updateRanges).toEqual([
      { start: 1, count: 1 },
      { start: 4, count: 1 }
    ])
    const version = attribute.version
    updateVoxelAttribute(attribute, new Int16Array([0, 8, 2, 3, 9]))
    expect(attribute.version).toBe(version)
  })

  it('shrinks draw ranges and bounds without reading old unused capacity', () => {
    const initial = buffers(8)
    initial.positions[15] = 1024
    const geometry = createVoxelGeometry(initial, true)
    const smaller = buffers(4)
    smaller.positions[0] = -16
    expect(updateVoxelGeometry(geometry, smaller)).toBe(true)
    expect(geometry.boundingBox?.min.x).toBe(-16)
    expect(geometry.boundingBox?.max.x).toBe(0)
    expect(geometry.getAttribute('position').array.length).toBe(24)
    expect(geometry.drawRange.count).toBe(6)
    expect(updateVoxelGeometry(geometry, buffers(12))).toBe(false)
    geometry.dispose()
  })
})
