import { Box3, BufferAttribute, BufferGeometry, DynamicDrawUsage, Sphere } from 'three'
import type { BakedVoxelModel } from './voxelModelGeometry'

/** Model geometry; terrain draws through `voxelTerrain.ts`. */
export type VoxelGeometryBuffers = BakedVoxelModel
const owned = new WeakSet<BufferAttribute>()

function attributes(
  buffers: VoxelGeometryBuffers
): Record<string, readonly [BufferAttribute['array'], number, boolean]> {
  return {
    position: [buffers.positions, 3, false],
    normal: [buffers.normals, 3, buffers.normalsNormalized],
    uv: [buffers.uvs, 2, false],
    color: [buffers.colors, 4, true],
    textureSlot: [buffers.slots, 1, false],
    modelUv: [buffers.modelUvs, 1, false]
  }
}

/** Keep GPU allocations while marking only the changed contiguous span dirty. */
export function updateVoxelAttribute(
  attribute: BufferAttribute,
  values: BufferAttribute['array']
): void {
  const previous = attribute.array
  if (previous === values) return
  const source = new DataView(values.buffer, values.byteOffset, values.byteLength)
  const target = new DataView(previous.buffer, previous.byteOffset, values.byteLength)
  let first = 0
  // A single byte representation keeps this hot loop monomorphic across
  // i8/i16/u16/u32/f32 attributes, and compares four bytes at once.
  let last = values.byteLength - 1
  if (values.byteOffset % 4 === 0 && previous.byteOffset % 4 === 0) {
    const count = Math.floor(values.byteLength / 4)
    const from = new Uint32Array(values.buffer, values.byteOffset, count)
    const to = new Uint32Array(previous.buffer, previous.byteOffset, count)
    let word = 0
    while (word < count && from[word] === to[word]) word++
    first = word * 4
    // First inspect a partial trailing word, then skip equal full words.
    while (last >= count * 4 && last >= first && target.getUint8(last) === source.getUint8(last))
      last--
    if (last === count * 4 - 1) {
      word = count - 1
      while (word * 4 >= first && from[word] === to[word]) word--
      last = word * 4 + 3
    }
  } else {
    while (first + 4 <= values.byteLength && target.getUint32(first) === source.getUint32(first))
      first += 4
    while (last - first >= 4 && target.getUint32(last - 3) === source.getUint32(last - 3)) last -= 4
  }
  while (first < values.byteLength && target.getUint8(first) === source.getUint8(first)) first++
  if (first === values.byteLength) {
    // Release the previous response's backing buffer when a newer transport
    // contains identical bytes. Three can retain the existing GPU allocation.
    if (!owned.has(attribute) && previous.length === values.length) attribute.array = values
    return
  }
  while (last > first && target.getUint8(last) === source.getUint8(last)) last--
  // Initial uploads can borrow transport arrays. Never mutate a source cache
  // when reusing its GPU buffer for a subsequent edit.
  if (!owned.has(attribute)) {
    attribute.array = previous.slice()
    owned.add(attribute)
  }
  const bytes = new Uint8Array(
    attribute.array.buffer,
    attribute.array.byteOffset,
    attribute.array.byteLength
  )
  bytes.set(new Uint8Array(values.buffer, values.byteOffset + first, last - first + 1), first)
  const elementSize = values.BYTES_PER_ELEMENT
  const start = Math.floor(first / elementSize)
  attribute.addUpdateRange(start, Math.ceil((last + 1) / elementSize) - start)
  attribute.needsUpdate = true
}

function finishGeometry(geometry: BufferGeometry, buffers: VoxelGeometryBuffers) {
  geometry.clearGroups()
  if (buffers.opaqueCount) geometry.addGroup(0, buffers.opaqueCount, 0)
  if (buffers.blendedCount) geometry.addGroup(buffers.opaqueCount, buffers.blendedCount, 1)
  geometry.setDrawRange(0, buffers.indices.length)
  // Ignore unused capacity after shrinking; bounds from the active input are
  // also cheaper than a second full vertex pass for a tight sphere.
  geometry.boundingBox ??= new Box3()
  geometry.boundingBox.setFromArray(buffers.positions)
  geometry.boundingSphere ??= new Sphere()
  geometry.boundingBox.getBoundingSphere(geometry.boundingSphere)
}

export function createVoxelGeometry(
  buffers: VoxelGeometryBuffers,
  dynamic = false,
  capacityScale = 1
): BufferGeometry {
  const geometry = new BufferGeometry()
  function attribute(array: BufferAttribute['array'], size: number, normalized = false) {
    let storage = array
    if (capacityScale > 1) {
      const Allocate = array.constructor as new (length: number) => typeof array
      storage = new Allocate(Math.ceil((array.length / size) * capacityScale) * size)
      storage.set(array)
    }
    const result = new BufferAttribute(storage, size, normalized)
    if (dynamic) result.setUsage(DynamicDrawUsage)
    if (storage !== array) owned.add(result)
    return result
  }
  for (const [name, [array, size, normalized]] of Object.entries(attributes(buffers))) {
    geometry.setAttribute(name, attribute(array, size, normalized))
  }
  geometry.setIndex(attribute(buffers.indices, 1))
  finishGeometry(geometry, buffers)
  return geometry
}

/** False means capacity/type changed and Three requires a new GPU allocation. */
export function updateVoxelGeometry(
  geometry: BufferGeometry,
  buffers: VoxelGeometryBuffers
): boolean {
  const values = attributes(buffers)
  for (const [name, [array, , normalized]] of Object.entries(values)) {
    const attribute = geometry.getAttribute(name)
    if (
      !(attribute instanceof BufferAttribute) ||
      attribute.normalized !== normalized ||
      attribute.array.constructor !== array.constructor ||
      attribute.array.length < array.length
    )
      return false
  }
  if (
    !geometry.index ||
    geometry.index.array.constructor !== buffers.indices.constructor ||
    geometry.index.array.length < buffers.indices.length
  )
    return false
  if (Object.keys(geometry.attributes).length !== Object.keys(values).length) return false
  for (const [name, [array]] of Object.entries(values)) {
    updateVoxelAttribute(geometry.getAttribute(name) as BufferAttribute, array)
  }
  updateVoxelAttribute(geometry.index, buffers.indices)
  finishGeometry(geometry, buffers)
  return true
}
