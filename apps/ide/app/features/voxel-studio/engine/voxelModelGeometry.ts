import { packBlockModel, BLOCK_WORDS, type BlockBounds } from './voxelGpuBuffers'
import { UV_AXES, UV_FACES } from '@salpland/pyrosome/blockUv'
import {
  FACE_DIRECTIONS,
  POLYGON_DIRECTION,
  type CompiledBedrockGeometry
} from '@salpland/model-viewer/core'
import {
  VOXEL_CROSS_KIND,
  VOXEL_QUAD_WORDS,
  expandQuadRecord,
  type VoxelGpuMesh
} from '@salpland/ide-runtime/protocol'
import {
  blockModelMaterial,
  blockModelMatrix,
  type BlockModelDefinition,
  type BlockModelMaterial
} from './blockModels'
import type { StudioBlock } from './studioTypes'

export type CompiledBlockModel = {
  definition: BlockModelDefinition
  geometry: CompiledBedrockGeometry
}

/** One palette entry's model instances as whole-block XYZ triples. */
export type ModelPlacement = { paletteIndex: number; cells: Int16Array }

/** Split instance runs into per-entry views without copying cells. */
export function modelPlacements(instances: VoxelGpuMesh['modelInstances']): ModelPlacement[] {
  const placements: ModelPlacement[] = []
  if (!instances) return placements
  for (let run = 0, start = 0; run < instances.runs.length; run += 2) {
    const count = instances.runs[run + 1]!
    placements.push({
      paletteIndex: instances.runs[run]!,
      cells: instances.cells.subarray(start * 3, (start + count) * 3)
    })
    start += count
  }
  return placements
}

type TerrainGroup = VoxelGpuMesh['groups'][number]

/** Terrain quads with atlas materials, as the terrain renderer uploads them. */
type TerrainQuads = {
  /** Quad records, ordered solid (0), cutout (1), blended (2). */
  quads: Uint32Array
  solid: number
  cutout: number
  /** `[minX, minY, minZ, maxX, maxY, maxZ]` in block sixteenths, or null when empty. */
  bounds: [number, number, number, number, number, number] | null
}

/**
 * Terrain quad records with their atlas materials, dropping fallback quads
 * that models replace. When every group is kept and the classes are already in
 * render order (`0` solid, `1` cutout, `2` blended — the mesher's order), the
 * transport array is reused in place. When `knownBounds` is provided for an
 * unreplaced mesh, the per-quad bounds scan is skipped.
 */
export function terrainQuads(
  mesh: VoxelGpuMesh,
  replaced: Pick<ReadonlySet<number>, 'size' | 'has'>,
  terrainMaterial: (
    paletteIndex: number,
    direction: TerrainGroup['direction'],
    color: number,
    materialClass: number
  ) => number,
  knownBounds?: readonly [number, number, number, number, number, number] | null
): TerrainQuads {
  const stride = VOXEL_QUAD_WORDS,
    cross = VOXEL_CROSS_KIND
  const groups = mesh.groups
  let solid = 0,
    cutout = 0,
    total = 0,
    previous = -1
  let ordered = true,
    removed = false
  const filter = replaced.size > 0
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!
    if (filter && replaced.has(g.paletteIndex)) {
      removed = true
      continue
    }
    if (g.materialClass < previous) ordered = false
    previous = g.materialClass
    total += g.quadCount
    if (g.materialClass === 0) solid += g.quadCount
    else if (g.materialClass === 1) cutout += g.quadCount
  }
  const reuse = ordered && !removed
  const quads = reuse ? mesh.quads : new Uint32Array(total * stride)
  // Scatter directly into three contiguous ranges. Resolve materials in
  // authored order even if the destination must reorder the classes.
  let aOffset = 0,
    bOffset = solid,
    cOffset = solid + cutout
  const measured = removed ? null : knownBounds
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!
    if (removed && replaced.has(g.paletteIndex)) continue
    const high = terrainMaterial(g.paletteIndex, g.direction, g.color, g.materialClass) << 16
    let start: number
    if (g.materialClass === 0) {
      start = aOffset
      aOffset += g.quadCount
    } else if (g.materialClass === 1) {
      start = bOffset
      bOffset += g.quadCount
    } else {
      start = cOffset
      cOffset += g.quadCount
    }
    const end = (start + g.quadCount) * stride
    let source = g.firstQuad * stride
    if (measured && reuse) {
      for (let word = start * stride + 1; word < end; word += stride)
        quads[word] = (quads[word]! & 65535) | high
      continue
    }
    for (let word = start * stride; word < end; word += stride, source += stride) {
      const second = mesh.quads[source + 1]!
      quads[word + 1] = (second & 65535) | high
      if (!reuse) {
        quads[word] = mesh.quads[source]!
        quads[word + 2] = mesh.quads[source + 2]!
        quads[word + 3] = mesh.quads[source + 3]!
      }
      if (measured) continue
      const first = quads[word]!
      const a = (first << 16) >> 16
      const b = first >> 16
      const c = (second << 16) >> 16
      const kind = quads[word + 3]! & 0xff
      let x0: number, y0: number, z0: number, x1: number, y1: number, z1: number
      if (kind >= cross) {
        x0 = a
        y0 = b
        z0 = c
        x1 = a + 16
        y1 = b + 16
        z1 = c + 16
      } else {
        const spans = quads[word + 2]!
        const spanU = spans & 0xffff
        const spanV = spans >>> 16
        if (kind < 2) {
          x0 = x1 = a
          y0 = b
          y1 = b + spanU
          z0 = c
          z1 = c + spanV
        } else if (kind < 4) {
          y0 = y1 = a
          x0 = b
          x1 = b + spanU
          z0 = c
          z1 = c + spanV
        } else {
          z0 = z1 = a
          x0 = b
          x1 = b + spanU
          y0 = c
          y1 = c + spanV
        }
      }
      if (x0 < minX) minX = x0
      if (y0 < minY) minY = y0
      if (z0 < minZ) minZ = z0
      if (x1 > maxX) maxX = x1
      if (y1 > maxY) maxY = y1
      if (z1 > maxZ) maxZ = z1
    }
  }
  const bounds: TerrainQuads['bounds'] = !total
    ? null
    : measured
      ? [...measured]
      : [minX, minY, minZ, maxX, maxY, maxZ]
  return {
    quads,
    solid,
    cutout,
    bounds
  }
}

const FACE_NORMALS = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1]
] as const

/** `UV_AXES` u and v coefficients per packed face, flattened for the mesh loop. */
const UV_COEFFICIENTS = Float64Array.from(
  UV_FACES.flatMap(face => [...UV_AXES[face].u, ...UV_AXES[face].v])
)
/** Row offset into `UV_COEFFICIENTS` per 3-bit face code; unknown codes project as south. */
const UV_COEFFICIENT_ROW = Int32Array.from({ length: 8 }, (_, code) =>
  code < UV_FACES.length ? code * 6 : UV_FACES.indexOf('south') * 6
)

/** One transformed template, shared by every placement of this model variant. */
export function bakeVoxelModel(
  model: CompiledBlockModel,
  block: StudioBlock | undefined,
  modelMaterial: (material: BlockModelMaterial | undefined) => number
) {
  const { geometry, definition } = model
  const matrix = blockModelMatrix(definition)
  // For R*S the inverse transpose is R/S. Reuse the scaled columns.
  const scale = definition.transform?.scale
  const sx = scale?.[0] ?? 1,
    sy = scale?.[1] ?? 1,
    sz = scale?.[2] ?? 1
  const mirrored = sx * sy * sz < 0
  const invertible = sx * sy * sz !== 0
  const nx = invertible ? 1 / (sx * sx) : 0,
    ny = invertible ? 1 / (sy * sy) : 0,
    nz = invertible ? 1 / (sz * sz) : 0
  let hash = 2166136261
  const blockName = block?.name ?? ''
  // Per code point, as before: astral names keep their colors.
  for (const character of blockName) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619)
  const color = (hash & 0xffffff) | 0x404040
  const colorR = (color >>> 16) & 255
  const colorG = (color >>> 8) & 255
  const colorB = color & 255
  const [width, height] = geometry.textureSize
  const invWidth16 = 16 / width
  const invHeight = 1 / height
  const { faces } = geometry
  const sourceVertexCount = geometry.positions.length / 3

  // One packed word per face records the resolved slot and draw flags.
  // Count first, then write directly into the final typed columns.
  const flags = new Uint32Array(faces.count)
  let vertices = 0,
    opaqueCount = 0,
    blendedCount = 0
  for (let face = 0; face < faces.count; face++) {
    const direction = faces.direction[face]!
    const material = blockModelMaterial(
      definition,
      geometry.materialInstances[faces.material[face]!] ?? null,
      direction === POLYGON_DIRECTION ? null : FACE_DIRECTIONS[direction]
    )
    const blend = material?.renderMethod === 'blend'
    const copies = material?.doubleSided ? 2 : 1
    flags[face] =
      (modelMaterial(material) & 65535) | (blend ? 65536 : 0) | (copies === 2 ? 131072 : 0)
    vertices += faces.vertexCount[face]! * copies
    if (blend) blendedCount += faces.indexCount[face]! * copies
    else opaqueCount += faces.indexCount[face]! * copies
  }
  const positions = new Float32Array(vertices * 3),
    normals = new Float32Array(vertices * 3)
  const uvs = new Float32Array(vertices * 2),
    slots = new Uint16Array(vertices)
  const colors = new Uint8Array(vertices * 4)
  const indices = new Uint32Array(opaqueCount + blendedCount)
  const remap = new Uint32Array(sourceVertexCount)
  const m = matrix,
    src = geometry.positions,
    ns = geometry.normals
  let count = 0,
    opaque = 0,
    blended = opaqueCount
  for (let face = 0; face < faces.count; face++) {
    const flag = flags[face]!,
      first = count
    const start = faces.indexStart[face]!,
      length = faces.indexCount[face]!
    const offset = flag & 65536 ? blended : opaque
    for (let i = 0; i < length; i++) {
      const source = geometry.indices[start + i]!
      let vertex = remap[source]! - 1
      if (vertex < first) {
        vertex = count++
        remap[source] = count
        const a = source * 3,
          b = vertex * 3
        const x = src[a]!,
          y = src[a + 1]!,
          z = src[a + 2]!
        positions[b] = m[0] * x + m[4] * y + m[8] * z + m[12]
        positions[b + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]
        positions[b + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]
        const u = ns[a]! * nx,
          v = ns[a + 1]! * ny,
          w = ns[a + 2]! * nz
        const dx = m[0] * u + m[4] * v + m[8] * w,
          dy = m[1] * u + m[5] * v + m[9] * w,
          dz = m[2] * u + m[6] * v + m[10] * w
        const inv = 1 / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1)
        normals[b] = dx * inv
        normals[b + 1] = dy * inv
        normals[b + 2] = dz * inv
        uvs[vertex * 2] = geometry.uvs[source * 2]! * invWidth16
        uvs[vertex * 2 + 1] = (1 - geometry.uvs[source * 2 + 1]! * invHeight) * 16
        slots[vertex] = flag
        colors[vertex * 4] = colorR
        colors[vertex * 4 + 1] = colorG
        colors[vertex * 4 + 2] = colorB
        colors[vertex * 4 + 3] = 255
      }
      indices[offset + i] = vertex
    }
    if (mirrored)
      for (let i = offset; i < offset + length; i += 3) {
        const b = indices[i + 1]!
        indices[i + 1] = indices[i + 2]!
        indices[i + 2] = b
      }
    if (flag & 131072) {
      const n = count - first
      positions.copyWithin(count * 3, first * 3, count * 3)
      uvs.copyWithin(count * 2, first * 2, count * 2)
      colors.copyWithin(count * 4, first * 4, count * 4)
      slots.copyWithin(count, first, count)
      for (let i = 0; i < n * 3; i++) normals[count * 3 + i] = -normals[first * 3 + i]!
      for (let i = offset; i < offset + length; i += 3) {
        indices[i + length] = indices[i]! + n
        indices[i + length + 1] = indices[i + 2]! + n
        indices[i + length + 2] = indices[i + 1]! + n
      }
      count += n
    }
    const next = offset + (flag & 131072 ? length * 2 : length)
    if (flag & 65536) blended = next
    else opaque = next
  }
  return {
    positions,
    normals,
    normalsNormalized: false,
    uvs,
    colors,
    slots,
    modelUvs: new Uint8Array(vertices).fill(1),
    indices,
    opaqueCount,
    blendedCount
  }
}

export type BakedVoxelModel = ReturnType<typeof bakeVoxelModel>

/** Scratch fields are valid only for the current region build. Different
 * palette entries may resolve to the same baked model. */
export type RegionModel = {
  buffers: ReturnType<typeof packBlockModel>
  first: number
  last: number
  count: number
  index: number
}

export function regionModel(buffers: BakedVoxelModel): RegionModel {
  return { buffers: packBlockModel(buffers), first: 0, last: 0, count: 0, index: -1 }
}

export const MODEL_INSTANCE_THRESHOLD = 8

/** The wire runs already own all the coordinates. Link runs by integer
 * offsets, retaining neither per-run objects nor views of previous uploads. */
export class ModelRuns<T extends RegionModel> {
  readonly models: T[] = []
  private marks = new Uint32Array(0)
  private epoch = 0
  private links = new Uint32Array(0)
  size = 0
  sparse = 0
  has(index: number) {
    return this.marks[index] === this.epoch
  }
  reset(runCount: number) {
    this.size = this.sparse = this.models.length = 0
    this.epoch = (this.epoch + 1) >>> 0
    if (!this.epoch) {
      this.marks.fill(0)
      this.epoch = 1
    }
    if (this.links.length < runCount * 3)
      this.links = new Uint32Array(Math.max(this.links.length * 2, runCount * 3))
  }
  add(model: T, paletteIndex: number, start: number, count: number) {
    if (paletteIndex >= this.marks.length) {
      const next = new Uint32Array(Math.max(paletteIndex + 1, this.marks.length * 2))
      next.set(this.marks)
      this.marks = next
    }
    this.marks[paletteIndex] = this.epoch
    const at = this.size++ * 3
    if (!model.buffers.indices.length || !count) return
    if (this.models[model.index] !== model) {
      model.index = this.models.length
      this.models.push(model)
      model.first = at
      model.count = 0
    } else {
      this.links[model.last + 2] = at
      if (model.count < MODEL_INSTANCE_THRESHOLD) this.sparse--
    }
    model.last = at
    model.count += count
    if (model.count < MODEL_INSTANCE_THRESHOLD) this.sparse++
    this.links[at] = start
    this.links[at + 1] = start + count * 3
    this.links[at + 2] = 0
  }
  firstChanged = 0
  lastChanged = 0
  minX = 0
  minY = 0
  minZ = 0
  maxX = 0
  maxY = 0
  maxZ = 0
  /** One scan computes the update span and the translation bounds. */
  writeCells(model: T, cells: Int16Array, values: Int16Array) {
    let firstChanged = Infinity,
      lastChanged = -1
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity
    let index = 0
    let at = model.first
    do {
      const end = this.links[at + 1]!
      for (let cell = this.links[at]!; cell < end; cell += 3, index++) {
        const x = cells[cell]!,
          y = cells[cell + 1]!,
          z = cells[cell + 2]!
        const offset = index * 3
        if (values[offset] !== x || values[offset + 1] !== y || values[offset + 2] !== z) {
          values[offset] = x
          values[offset + 1] = y
          values[offset + 2] = z
          firstChanged = Math.min(firstChanged, offset)
          lastChanged = offset + 2
        }
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
        minZ = Math.min(minZ, z)
        maxZ = Math.max(maxZ, z)
      }
      at = this.links[at + 2]!
    } while (at)
    this.firstChanged = firstChanged
    this.lastChanged = lastChanged
    this.minX = minX
    this.minY = minY
    this.minZ = minZ
    this.maxX = maxX
    this.maxY = maxY
    this.maxZ = maxZ
  }
  start(at: number) {
    return this.links[at]!
  }
  end(at: number) {
    return this.links[at + 1]!
  }
  next(at: number) {
    return this.links[at + 2]!
  }
}

/** Merge sparse variants without creating one draw call for every unique block state. */
export function mergeBakedVoxelModels(runs: ModelRuns<RegionModel>, cells: Int16Array) {
  let vertexCount = 0
  let opaqueCount = 0
  let blendedCount = 0
  for (const { buffers: model, count: instances } of runs.models) {
    if (instances >= MODEL_INSTANCE_THRESHOLD) continue
    vertexCount += (model.vertices.length / BLOCK_WORDS) * instances
    opaqueCount += model.opaqueCount * instances
    blendedCount += model.blendedCount * instances
  }
  const vertices = new Float32Array(vertexCount * BLOCK_WORDS)
  const words = new Uint32Array(vertices.buffer)
  const bounds: BlockBounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  const indices = new Uint32Array(opaqueCount + blendedCount)
  let vertexOffset = 0
  let opaqueOffset = 0
  let blendOffset = opaqueCount
  for (const entry of runs.models) {
    if (entry.count >= MODEL_INSTANCE_THRESHOLD) continue
    const model = entry.buffers
    const count = model.vertices.length / BLOCK_WORDS
    const b = model.bounds
    const modelIndices = model.indices
    const modelOpaqueCount = model.opaqueCount
    const modelIndexCount = modelIndices.length
    let at = entry.first
    do {
      const end = runs.end(at)
      for (let cell = runs.start(at); cell < end; cell += 3) {
        const x = cells[cell]! * 16
        const y = cells[cell + 1]! * 16
        const z = cells[cell + 2]! * 16
        const start = vertexOffset * BLOCK_WORDS
        words.set(model.words, start)
        for (let v = start; v < start + model.vertices.length; v += BLOCK_WORDS) {
          vertices[v]! += x
          vertices[v + 1]! += y
          vertices[v + 2]! += z
        }
        bounds[0] = Math.min(bounds[0], b[0] + x)
        bounds[1] = Math.min(bounds[1], b[1] + y)
        bounds[2] = Math.min(bounds[2], b[2] + z)
        bounds[3] = Math.max(bounds[3], b[3] + x)
        bounds[4] = Math.max(bounds[4], b[4] + y)
        bounds[5] = Math.max(bounds[5], b[5] + z)
        for (let index = 0; index < modelOpaqueCount; index++)
          indices[opaqueOffset++] = modelIndices[index]! + vertexOffset
        for (let index = modelOpaqueCount; index < modelIndexCount; index++)
          indices[blendOffset++] = modelIndices[index]! + vertexOffset
        vertexOffset += count
      }
      at = runs.next(at)
    } while (at)
  }
  return { vertices, words, indices, opaqueCount, blendedCount, bounds }
}

/**
 * Join compiled entity-format models and any expanded terrain into two atlas
 * draw ranges of float attributes. Region terrain uses [terrainQuads].
 */
export function voxelModelGeometry(
  mesh: VoxelGpuMesh,
  palette: readonly StudioBlock[],
  models: ReadonlyMap<number, CompiledBlockModel>,
  terrainMaterial: (
    paletteIndex: number,
    direction: TerrainGroup['direction'],
    color: number
  ) => number,
  modelMaterial: (material: BlockModelMaterial | undefined) => number
) {
  // Only replace fallbacks when instance positions are present. This also
  // supports older cached uploads while their regions are being refreshed.
  const placements = modelPlacements(mesh.modelInstances)
  const instanced = new Set<number>()
  const bakedTemplates = new Map<number, BakedVoxelModel>()
  let vertexCount = 0
  let opaqueCount = 0
  let blendedCount = 0

  for (let index = 0; index < placements.length; index++) {
    const { paletteIndex, cells } = placements[index]!
    instanced.add(paletteIndex)
    const model = models.get(paletteIndex)
    if (!model) continue
    let template = bakedTemplates.get(paletteIndex)
    if (!template) {
      template = bakeVoxelModel(model, palette[paletteIndex], modelMaterial)
      bakedTemplates.set(paletteIndex, template)
    }
    const instances = cells.length / 3
    vertexCount += (template.positions.length / 3) * instances
    opaqueCount += template.opaqueCount * instances
    blendedCount += template.blendedCount * instances
  }

  const keptGroups: TerrainGroup[] = []
  for (let index = 0; index < mesh.groups.length; index++) {
    const group = mesh.groups[index]!
    if (models.has(group.paletteIndex) && instanced.has(group.paletteIndex)) continue
    keptGroups.push(group)
    vertexCount += group.quadCount * 4
    if (group.materialClass === 2) blendedCount += group.quadCount * 6
    else opaqueCount += group.quadCount * 6
  }

  const positions = new Float32Array(vertexCount * 3)
  const normals = new Float32Array(vertexCount * 3)
  const uvs = new Float32Array(vertexCount * 2)
  const colors = new Uint8Array(vertexCount * 4)
  const slots = new Uint16Array(vertexCount)
  const modelUvs = new Uint8Array(vertexCount)
  const indices = new Uint32Array(opaqueCount + blendedCount)

  let vertexOffset = 0
  let opaqueOffset = 0
  let blendOffset = opaqueCount
  const scratchPositions = new Int16Array(12)
  const scratchFaces = new Uint8Array(4)

  for (let groupIndex = 0; groupIndex < keptGroups.length; groupIndex++) {
    const group = keptGroups[groupIndex]!
    const first = vertexOffset
    const slot = terrainMaterial(group.paletteIndex, group.direction, group.color)
    const colorR = (group.color >> 16) & 0xff
    const colorG = (group.color >> 8) & 0xff
    const colorB = group.color & 0xff
    const quadEnd = group.firstQuad + group.quadCount
    for (let quad = group.firstQuad; quad < quadEnd; quad++) {
      expandQuadRecord(mesh.quads, quad, scratchPositions, scratchFaces, 0)
      for (let vertex = 0; vertex < 4; vertex++) {
        const s3 = vertex * 3
        const x = scratchPositions[s3]!
        const y = scratchPositions[s3 + 1]!
        const z = scratchPositions[s3 + 2]!
        const face = scratchFaces[vertex]!
        const normalVec = FACE_NORMALS[(face >> 3) & 7] ?? FACE_NORMALS[3]
        const v3 = vertexOffset * 3
        const v2 = vertexOffset * 2
        const v4 = vertexOffset * 4
        positions[v3] = x
        positions[v3 + 1] = y
        positions[v3 + 2] = z
        normals[v3] = normalVec[0]
        normals[v3 + 1] = normalVec[1]
        normals[v3 + 2] = normalVec[2]
        // `projectUv` without the tuple: same table, same `0 +` order.
        const c = UV_COEFFICIENT_ROW[face & 7]!
        uvs[v2] =
          0 + UV_COEFFICIENTS[c]! * x + UV_COEFFICIENTS[c + 1]! * y + UV_COEFFICIENTS[c + 2]! * z
        uvs[v2 + 1] =
          0 +
          UV_COEFFICIENTS[c + 3]! * x +
          UV_COEFFICIENTS[c + 4]! * y +
          UV_COEFFICIENTS[c + 5]! * z
        colors[v4] = colorR
        colors[v4 + 1] = colorG
        colors[v4 + 2] = colorB
        colors[v4 + 3] = (face >> 6) * 85
        slots[vertexOffset] = slot
        vertexOffset++
      }
    }
    const indexEnd = first + group.quadCount * 4
    if (group.materialClass === 2) {
      for (let quad = first; quad < indexEnd; quad += 4) {
        indices[blendOffset++] = quad
        indices[blendOffset++] = quad + 1
        indices[blendOffset++] = quad + 2
        indices[blendOffset++] = quad
        indices[blendOffset++] = quad + 2
        indices[blendOffset++] = quad + 3
      }
    } else {
      for (let quad = first; quad < indexEnd; quad += 4) {
        indices[opaqueOffset++] = quad
        indices[opaqueOffset++] = quad + 1
        indices[opaqueOffset++] = quad + 2
        indices[opaqueOffset++] = quad
        indices[opaqueOffset++] = quad + 2
        indices[opaqueOffset++] = quad + 3
      }
    }
  }

  for (let index = 0; index < placements.length; index++) {
    const { paletteIndex, cells } = placements[index]!
    const template = bakedTemplates.get(paletteIndex)
    if (!template) continue
    const count = template.positions.length / 3
    const tplPositions = template.positions
    const tplIndices = template.indices
    const tplOpaqueCount = template.opaqueCount
    const tplIndexCount = tplIndices.length
    for (let cell = 0; cell < cells.length; cell += 3) {
      const x = cells[cell]! * 16
      const y = cells[cell + 1]! * 16
      const z = cells[cell + 2]! * 16
      const base3 = vertexOffset * 3
      for (let vertex = 0, from = 0; vertex < count; vertex++, from += 3) {
        const to = base3 + from
        positions[to] = tplPositions[from]! + x
        positions[to + 1] = tplPositions[from + 1]! + y
        positions[to + 2] = tplPositions[from + 2]! + z
      }
      normals.set(template.normals, base3)
      uvs.set(template.uvs, vertexOffset * 2)
      colors.set(template.colors, vertexOffset * 4)
      slots.set(template.slots, vertexOffset)
      modelUvs.fill(1, vertexOffset, vertexOffset + count)
      for (let idx = 0; idx < tplOpaqueCount; idx++)
        indices[opaqueOffset++] = tplIndices[idx]! + vertexOffset
      for (let idx = tplOpaqueCount; idx < tplIndexCount; idx++)
        indices[blendOffset++] = tplIndices[idx]! + vertexOffset
      vertexOffset += count
    }
  }

  return {
    positions,
    normals,
    normalsNormalized: false,
    uvs,
    colors,
    slots,
    modelUvs,
    indices,
    opaqueCount,
    blendedCount
  }
}
