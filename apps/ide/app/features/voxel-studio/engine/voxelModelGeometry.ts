import { Matrix3, Vector3 } from 'three'
import { UV_AXES, UV_FACES } from '~/features/shared/blockUv'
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
  replaced: ReadonlySet<number>,
  terrainMaterial: (
    paletteIndex: number,
    direction: TerrainGroup['direction'],
    color: number,
    materialClass: number
  ) => number,
  knownBounds?: readonly [number, number, number, number, number, number] | null
): TerrainQuads {
  const kept = mesh.groups.filter(group => !replaced.has(group.paletteIndex))
  const materials = kept.map(group =>
    terrainMaterial(group.paletteIndex, group.direction, group.color, group.materialClass)
  )
  let ordered = kept.length === mesh.groups.length
  for (let index = 1; ordered && index < kept.length; index++)
    ordered = kept[index - 1]!.materialClass <= kept[index]!.materialClass
  let quads = mesh.quads
  let solid = 0
  let cutout = 0
  if (ordered) {
    for (const group of kept) {
      if (group.materialClass === 0) solid += group.quadCount
      else if (group.materialClass === 1) cutout += group.quadCount
    }
  } else {
    const total = kept.reduce((sum, group) => sum + group.quadCount, 0)
    quads = new Uint32Array(total * VOXEL_QUAD_WORDS)
    let offset = 0
    for (const materialClass of [0, 1, 2] as const) {
      for (const group of kept) {
        if (group.materialClass !== materialClass) continue
        quads.set(
          mesh.quads.subarray(
            group.firstQuad * VOXEL_QUAD_WORDS,
            (group.firstQuad + group.quadCount) * VOXEL_QUAD_WORDS
          ),
          offset * VOXEL_QUAD_WORDS
        )
        offset += group.quadCount
      }
      if (materialClass === 0) solid = offset
      else if (materialClass === 1) cutout = offset - solid
    }
  }
  const runs: Array<readonly [TerrainGroup, number]> = ordered
    ? kept.map((group, index) => [group, materials[index]!] as const)
    : ([0, 1, 2] as const).flatMap(materialClass =>
        kept
          .map((group, index) => [group, materials[index]!] as const)
          .filter(([group]) => group.materialClass === materialClass)
      )
  // Fast path: when Rust supplied bounds and no groups were replaced (in any
  // class order, since reordering keeps every quad), only stamp the material id
  // into word 1 without decoding each quad's extents.
  if (kept.length === mesh.groups.length && knownBounds) {
    let quad = 0
    for (const [group, material] of runs) {
      const high = material << 16
      const end = (quad + group.quadCount) * VOXEL_QUAD_WORDS
      for (let word = quad * VOXEL_QUAD_WORDS + 1; word < end; word += VOXEL_QUAD_WORDS)
        quads[word] = (quads[word]! & 0xffff) | high
      quad += group.quadCount
    }
    return {
      quads,
      solid,
      cutout,
      bounds: quad > 0 ? [...knownBounds] : null
    }
  }
  // Materials occupy the high half of word 1; groups are contiguous runs.
  // Bounds are `[plane, u, v]` extents mapped through each direction's axes.
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  let quad = 0
  for (const [group, material] of runs) {
    const high = material << 16
    const end = (quad + group.quadCount) * VOXEL_QUAD_WORDS
    for (let word = quad * VOXEL_QUAD_WORDS; word < end; word += VOXEL_QUAD_WORDS) {
      const second = quads[word + 1]!
      quads[word + 1] = (second & 0xffff) | high
      const first = quads[word]!
      const a = (first << 16) >> 16
      const b = first >> 16
      const c = (second << 16) >> 16
      const kind = quads[word + 3]! & 0xff
      let x0: number, y0: number, z0: number, x1: number, y1: number, z1: number
      if (kind >= VOXEL_CROSS_KIND) {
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
    quad += group.quadCount
  }
  const bounds: TerrainQuads['bounds'] = quad > 0 ? [minX, minY, minZ, maxX, maxY, maxZ] : null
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
  const normalMatrix = new Matrix3().getNormalMatrix(matrix)
  const mirrored = matrix.determinant() < 0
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

  // Reusable flat remap table stamped per face: avoids `new Map()` per face
  // and `new Map()` per double-sided face.
  const remap = new Int32Array(sourceVertexCount)
  const remapStamp = new Int32Array(sourceVertexCount)

  const positions: number[] = []
  const normals: number[] = []
  const uvs: number[] = []
  const colors: number[] = []
  const slots: number[] = []
  const opaqueIndices: number[] = []
  const blendedIndices: number[] = []

  const point = new Vector3()
  const normal = new Vector3()
  const sourcePositions = geometry.positions
  const sourceNormals = geometry.normals
  const sourceUvs = geometry.uvs
  const sourceIndices = geometry.indices

  for (let face = 0; face < faces.count; face++) {
    const stamp = face + 1
    const direction = faces.direction[face]!
    const material = blockModelMaterial(
      definition,
      geometry.materialInstances[faces.material[face]!] ?? null,
      direction === POLYGON_DIRECTION ? null : FACE_DIRECTIONS[direction]
    )
    const slot = modelMaterial(material)
    const target = material?.renderMethod === 'blend' ? blendedIndices : opaqueIndices
    const primitiveStart = target.length
    const faceVertexStart = positions.length / 3
    const indexStart = faces.indexStart[face]!
    const indexEnd = indexStart + faces.indexCount[face]!

    for (let index = indexStart; index < indexEnd; index++) {
      const source = sourceIndices[index]!
      let vertex: number
      if (remapStamp[source] === stamp) {
        vertex = remap[source]!
      } else {
        vertex = positions.length / 3
        remapStamp[source] = stamp
        remap[source] = vertex
        point.fromArray(sourcePositions, source * 3).applyMatrix4(matrix)
        positions.push(point.x, point.y, point.z)
        normal.fromArray(sourceNormals, source * 3).applyNormalMatrix(normalMatrix)
        normals.push(normal.x, normal.y, normal.z)
        // The shared compiler uses top-left texel UVs. Terrain uses V-up
        // sixteenths; invert V here for the common atlas shader.
        uvs.push(
          sourceUvs[source * 2]! * invWidth16,
          (1 - sourceUvs[source * 2 + 1]! * invHeight) * 16
        )
        colors.push(colorR, colorG, colorB, 255)
        slots.push(slot)
      }
      target.push(vertex)
    }

    const primitiveEnd = target.length
    // A negative scale changes triangle handedness, while the inverse
    // transpose still gives the outward normal of the mirrored surface.
    if (mirrored) {
      for (let index = primitiveStart; index < primitiveEnd; index += 3) {
        const tmp = target[index + 1]!
        target[index + 1] = target[index + 2]!
        target[index + 2] = tmp
      }
    }

    if (material?.doubleSided) {
      const faceVertexCount = positions.length / 3 - faceVertexStart
      for (let vertex = faceVertexStart; vertex < faceVertexStart + faceVertexCount; vertex++) {
        const v3 = vertex * 3
        const v2 = vertex * 2
        const v4 = vertex * 4
        positions.push(positions[v3]!, positions[v3 + 1]!, positions[v3 + 2]!)
        normals.push(-normals[v3]!, -normals[v3 + 1]!, -normals[v3 + 2]!)
        uvs.push(uvs[v2]!, uvs[v2 + 1]!)
        colors.push(colors[v4]!, colors[v4 + 1]!, colors[v4 + 2]!, colors[v4 + 3]!)
        slots.push(slots[vertex]!)
      }
      // Back vertices are emitted contiguously right after the face's front vertices,
      // so every front vertex `v` maps to `v + faceVertexCount` without a hash table.
      for (let index = primitiveStart; index < primitiveEnd; index += 3) {
        target.push(
          target[index]! + faceVertexCount,
          target[index + 2]! + faceVertexCount,
          target[index + 1]! + faceVertexCount
        )
      }
    }
  }

  const vertexCount = positions.length / 3
  const opaqueCount = opaqueIndices.length
  const blendedCount = blendedIndices.length
  const indices = new Uint32Array(opaqueCount + blendedCount)
  indices.set(opaqueIndices, 0)
  indices.set(blendedIndices, opaqueCount)
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    normalsNormalized: false,
    uvs: new Float32Array(uvs),
    colors: new Uint8Array(colors),
    slots: new Uint16Array(slots),
    modelUvs: new Uint8Array(vertexCount).fill(1),
    indices,
    opaqueCount,
    blendedCount
  }
}

export type BakedVoxelModel = ReturnType<typeof bakeVoxelModel>

/** Merge sparse variants without creating one draw call for every unique block state. */
export function mergeBakedVoxelModels(
  placements: readonly ModelPlacement[],
  models: ReadonlyMap<number, BakedVoxelModel>
) {
  let vertexCount = 0
  let opaqueCount = 0
  let blendedCount = 0
  for (const { paletteIndex, cells } of placements) {
    const model = models.get(paletteIndex)
    if (!model) continue
    const instances = cells.length / 3
    vertexCount += (model.positions.length / 3) * instances
    opaqueCount += model.opaqueCount * instances
    blendedCount += model.blendedCount * instances
  }
  const positions = new Float32Array(vertexCount * 3)
  const normals = new Float32Array(vertexCount * 3)
  const uvs = new Float32Array(vertexCount * 2)
  const colors = new Uint8Array(vertexCount * 4)
  const slots = new Uint16Array(vertexCount)
  const modelUvs = new Uint8Array(vertexCount).fill(1)
  const indices = new Uint32Array(opaqueCount + blendedCount)
  let vertexOffset = 0
  let opaqueOffset = 0
  let blendOffset = opaqueCount
  for (const { paletteIndex, cells } of placements) {
    const model = models.get(paletteIndex)
    if (!model) continue
    const count = model.positions.length / 3
    const modelPositions = model.positions
    const modelIndices = model.indices
    const modelOpaqueCount = model.opaqueCount
    const modelIndexCount = modelIndices.length
    for (let cell = 0; cell < cells.length; cell += 3) {
      const x = cells[cell]! * 16
      const y = cells[cell + 1]! * 16
      const z = cells[cell + 2]! * 16
      const base3 = vertexOffset * 3
      for (let vertex = 0, from = 0; vertex < count; vertex++, from += 3) {
        const to = base3 + from
        positions[to] = modelPositions[from]! + x
        positions[to + 1] = modelPositions[from + 1]! + y
        positions[to + 2] = modelPositions[from + 2]! + z
      }
      normals.set(model.normals, base3)
      uvs.set(model.uvs, vertexOffset * 2)
      colors.set(model.colors, vertexOffset * 4)
      slots.set(model.slots, vertexOffset)
      for (let index = 0; index < modelOpaqueCount; index++)
        indices[opaqueOffset++] = modelIndices[index]! + vertexOffset
      for (let index = modelOpaqueCount; index < modelIndexCount; index++)
        indices[blendOffset++] = modelIndices[index]! + vertexOffset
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
