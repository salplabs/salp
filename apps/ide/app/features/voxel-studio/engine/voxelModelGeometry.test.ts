import { describe, expect, it } from 'vitest'
import { Vector3 } from '@salplabs/scene'
import { compileBedrockGeometry } from '@salplabs/model-viewer/core'
import {
  expandQuadRecords,
  packModelInstances,
  writeRectQuad,
  type VoxelGpuMesh
} from '@salplabs/ide-runtime/protocol'
import type { BlockModelDefinition } from './blockModels'
import {
  bakeVoxelModel,
  mergeBakedVoxelModels,
  ModelRuns,
  regionModel,
  terrainQuads,
  voxelModelGeometry,
  type CompiledBlockModel
} from './voxelModelGeometry'
import type { StudioBlock } from './studioTypes'

const block: StudioBlock = { name: 'test:model', states: {}, version: 1 }
const definition: BlockModelDefinition = {
  geometry: {
    description: { texture_width: 64, texture_height: 32 },
    bones: [
      {
        name: 'root',
        cubes: [
          {
            origin: [-8, 0, -8],
            size: [16, 8, 16],
            uv: {
              north: { uv: [32, 16], uv_size: [16, 8], material_instance: 'front' },
              up: { uv: [0, 0], uv_size: [16, 16], material_instance: 'top' }
            }
          }
        ]
      }
    ]
  },
  materials: {
    front: { texture: 'custom/front' },
    top: { texture: 'custom/top', renderMethod: 'blend' }
  }
}
const model: CompiledBlockModel = {
  definition,
  geometry: compileBedrockGeometry(definition.geometry)
}

/** A 16×16 north face at `x = 16 * u` and `z = 0`, with corner lights `light`. */
function northQuad(out: Uint32Array, quad: number, u = quad, light = 0xff) {
  writeRectQuad(out, quad, 4, Int16Array.of(0, u * 16, 0, 16, 16), Uint8Array.of(light), 0)
}

function mesh(): VoxelGpuMesh {
  const quads = new Uint32Array(4)
  northQuad(quads, 0)
  return {
    quads,
    groups: [
      {
        paletteIndex: 0,
        direction: 'north',
        materialClass: 0,
        color: 0xffffff,
        firstQuad: 0,
        quadCount: 1
      }
    ],
    modelInstances: packModelInstances([{ x: -2, y: 3, z: 4, paletteIndex: 0 }])
  }
}

/** One fallback quad of palette 0, then `terrainQuads` quads of palette 1, one group each. */
function mixedMesh(terrainQuads: number): VoxelGpuMesh {
  const input = mesh()
  const count = terrainQuads + 1
  const quads = new Uint32Array(count * 4)
  const groups: VoxelGpuMesh['groups'] = []
  for (let quad = 0; quad < count; quad++) {
    northQuad(quads, quad)
    groups.push({ ...input.groups[0]!, paletteIndex: quad ? 1 : 0, firstQuad: quad })
  }
  return { ...input, quads, groups }
}

const uOf = (quads: Uint32Array, quad: number) => (quads[quad * 4]! >> 16) / 16
const materialOf = (quads: Uint32Array, quad: number) => quads[quad * 4 + 1]! >>> 16

describe('terrain quads and shared model templates', () => {
  it('drops a replaced fallback group and gives the rest their materials', () => {
    const input = mixedMesh(7)
    const result = terrainQuads(input, new Set([0]), () => 9)
    expect(result.quads).not.toBe(input.quads)
    expect(result.quads).toHaveLength(7 * 4)
    expect(result.solid).toBe(7)
    expect(result.cutout).toBe(0)
    expect(Array.from({ length: 7 }, (_, quad) => uOf(result.quads, quad))).toEqual([
      1, 2, 3, 4, 5, 6, 7
    ])
    expect(Array.from({ length: 7 }, (_, quad) => materialOf(result.quads, quad))).toEqual(
      Array(7).fill(9)
    )
    // Bounds in sixteenths: x from 16 to 128, one block tall, at z = 0.
    expect(result.bounds).toEqual([16, 0, 0, 128, 16, 0])
  })

  it('orders solid, cutout and blended quads in render-pass order', () => {
    const input = mixedMesh(9)
    input.groups.forEach((group, index) => {
      group.paletteIndex = index % 2 === 0 ? 0 : index
      group.materialClass = index % 4 === 1 ? 2 : index === 3 ? 1 : 0
    })
    const result = terrainQuads(input, new Set([0]), palette => palette)
    // Kept quads 1, 3, 5, 7, 9: solid 7, cutout 3, blended 1, 5, 9.
    expect(result.solid).toBe(1)
    expect(result.cutout).toBe(1)
    expect(Array.from({ length: 5 }, (_, quad) => materialOf(result.quads, quad))).toEqual([
      7, 3, 1, 5, 9
    ])
    expect(Array.from({ length: 5 }, (_, quad) => uOf(result.quads, quad))).toEqual([7, 3, 1, 5, 9])
  })

  it('writes materials into the transport array when every group is kept in order', () => {
    const input = mesh()
    const result = terrainQuads(input, new Set([99]), () => 7)
    expect(result.quads).toBe(input.quads)
    expect(result.solid).toBe(1)
    expect(result.cutout).toBe(0)
    expect(materialOf(result.quads, 0)).toBe(7)
    // The plane and V stay in the low halves of words 0 and 1.
    expect(result.quads[1]! & 0xffff).toBe(0)
  })

  it('passes each group fallback color to its material', () => {
    const input = mesh()
    input.groups[0]!.color = 0x123456
    const colors: number[] = []
    terrainQuads(input, new Set(), (_palette, _direction, color) => colors.push(color))
    expect(colors).toEqual([0x123456])
  })

  it('reorders groups that arrive blended first', () => {
    const input = mixedMesh(2)
    input.groups[0]!.materialClass = 2
    const result = terrainQuads(input, new Set(), (palette, _direction, color) =>
      palette === 0 ? 5 : color === 0xffffff ? 6 : 0
    )
    expect(result.solid).toBe(2)
    expect(result.cutout).toBe(0)
    expect([0, 1, 2].map(quad => uOf(result.quads, quad))).toEqual([1, 2, 0])
    expect([0, 1, 2].map(quad => materialOf(result.quads, quad))).toEqual([6, 6, 5])
  })

  it('keeps per-quad bounds identical across plane axes, crosses and mixed-kind groups', () => {
    let seed = 7
    const random = (limit: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) >> 8) % limit
    const quads = new Uint32Array(4 * 400)
    const groups: VoxelGpuMesh['groups'] = []
    const base = mesh().groups[0]!
    let quad = 0
    // Five groups per direction-class mix: six pure planes, a cross group, a mixed legacy group.
    const kindsPerGroup = [[0], [1], [2], [3], [4], [5], [8, 9, 10, 11], [0, 3, 5, 8, 1, 4]]
    for (const [index, kinds] of kindsPerGroup.entries()) {
      const count = 24
      for (let n = 0; n < count; n++, quad++) {
        const kind = kinds[n % kinds.length]!
        const word = quad * 4
        const a = random(200) - 100
        const b = random(200) - 100
        const c = random(200) - 100
        quads[word] = (a & 0xffff) | ((b & 0xffff) << 16)
        quads[word + 1] = c & 0xffff
        quads[word + 2] = kind >= 8 ? 0 : random(17) | (random(17) << 16)
        quads[word + 3] = kind | (0xff << 8)
      }
      groups.push({ ...base, paletteIndex: index, firstQuad: quad - count, quadCount: count })
    }
    const input: VoxelGpuMesh = { ...mesh(), quads: quads.slice(0, quad * 4), groups }
    const reference = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (let q = 0; q < quad; q++) {
      const w = q * 4
      const a = (quads[w]! << 16) >> 16
      const b = quads[w]! >> 16
      const c = (quads[w + 1]! << 16) >> 16
      const kind = quads[w + 3]! & 0xff
      const u = quads[w + 2]! & 0xffff
      const v = quads[w + 2]! >>> 16
      const [lo, hi] =
        kind >= 8
          ? [
              [a, b, c],
              [a + 16, b + 16, c + 16]
            ]
          : kind < 2
            ? [
                [a, b, c],
                [a, b + u, c + v]
              ]
            : kind < 4
              ? [
                  [b, a, c],
                  [b + u, a, c + v]
                ]
              : [
                  [b, c, a],
                  [b + u, c + v, a]
                ]
      for (let axis = 0; axis < 3; axis++) {
        reference[axis] = Math.min(reference[axis]!, lo![axis]!)
        reference[axis + 3] = Math.max(reference[axis + 3]!, hi![axis]!)
      }
    }
    const result = terrainQuads(input, new Set(), () => 3)
    expect(result.bounds).toEqual(reference)
    expect(Array.from({ length: quad }, (_, q) => materialOf(result.quads, q))).toEqual(
      Array(quad).fill(3)
    )
  })

  it('reuses known bounds for an unreplaced mesh even when classes need reordering', () => {
    const input = mixedMesh(2)
    input.groups[0]!.materialClass = 2
    const known = [1, 2, 3, 4, 5, 6] as const
    const result = terrainQuads(input, new Set(), () => 4, known)
    expect(result.bounds).toEqual([...known])
    expect([0, 1, 2].map(quad => uOf(result.quads, quad))).toEqual([1, 2, 0])
    expect([0, 1, 2].map(quad => materialOf(result.quads, quad))).toEqual([4, 4, 4])
  })

  it('has no bounds when every quad is replaced', () => {
    const result = terrainQuads(mesh(), new Set([0]), () => 1)
    expect(result.quads).toHaveLength(0)
    expect(result.bounds).toBeNull()
  })

  it('merges cached sparse variants with the same UVs, materials and lighting as the original builder', () => {
    const input = mesh()
    input.quads = new Uint32Array()
    input.groups = []
    input.modelInstances = packModelInstances([
      { x: -2, y: 3, z: 4, paletteIndex: 0 },
      { x: 5, y: -2, z: -3, paletteIndex: 0 }
    ])
    const material = (value: { texture: string } | undefined) =>
      value?.texture === 'custom/front' ? 5 : 6
    const baked = bakeVoxelModel(model, block, material)
    const runs = new ModelRuns()
    const entry = regionModel(baked)
    runs.reset(2)
    runs.add(entry, 0, 0, 1)
    runs.add(entry, 3, 3, 1)
    expect(runs.has(0)).toBe(true)
    expect(runs.has(3)).toBe(true)
    expect(runs.models).toHaveLength(1)
    expect(runs.sparse).toBe(1)
    const merged = mergeBakedVoxelModels(runs, input.modelInstances.cells)
    runs.reset(2)
    runs.add(entry, 3, 0, 6)
    runs.add(entry, 4, 18, 2)
    expect(runs.has(0)).toBe(false)
    expect(runs.sparse).toBe(0)
    expect(entry.count).toBe(8)
    const expected = voxelModelGeometry(input, [block], new Map([[0, model]]), () => 0, material)
    expect(merged.indices).toEqual(expected.indices)
    for (let i = 0; i < expected.slots.length; i++) {
      const v = i * 7
      expect(merged.vertices.subarray(v, v + 3)).toEqual(
        expected.positions.subarray(i * 3, i * 3 + 3)
      )
      expect(merged.vertices.subarray(v + 3, v + 5)).toEqual(
        expected.uvs.subarray(i * 2, i * 2 + 2)
      )
      expect(merged.words[v + 6]! & 65535).toBe(expected.slots[i])
      expect(merged.words[v + 5]).toBe(new Uint32Array(expected.colors.buffer)[i])
    }
    expect(merged.opaqueCount).toBe(expected.opaqueCount)
    expect(merged.blendedCount).toBe(expected.blendedCount)
  })
})

describe('voxel model geometry', () => {
  it('replaces fallback faces, places models at signed local coordinates, and splits material classes', () => {
    const result = voxelModelGeometry(
      mesh(),
      [block],
      new Map([[0, model]]),
      () => 99,
      material => (material?.texture === 'custom/front' ? 5 : 6)
    )
    expect(result.opaqueCount).toBe(6)
    expect(result.blendedCount).toBe(6)
    expect(result.indices).toHaveLength(12)
    expect(new Set(result.slots)).toEqual(new Set([5, 6]))
    const axes = [0, 1, 2].map(axis =>
      Array.from(result.positions).filter((_, index) => index % 3 === axis)
    )
    expect(axes.map(values => [Math.min(...values), Math.max(...values)])).toEqual([
      [-32, -16],
      [48, 56],
      [64, 80]
    ])
    expect([...result.modelUvs]).toEqual(Array(result.slots.length).fill(1))
    expect([...result.normals].every(value => Math.abs(value) <= 1)).toBe(true)
  })

  it('normalizes top-left model UVs by both logical sheet dimensions without repeating', () => {
    const result = voxelModelGeometry(
      mesh(),
      [block],
      new Map([[0, model]]),
      () => 0,
      material => (material?.texture === 'custom/front' ? 5 : 6)
    )
    const frontUvs = Array.from(result.uvs).filter(
      (_, index) => result.slots[Math.floor(index / 2)] === 5
    )
    expect(frontUvs.filter((_, index) => index % 2 === 0).sort((a, b) => a - b)).toEqual([
      8, 8, 12, 12
    ])
    expect(frontUvs.filter((_, index) => index % 2 === 1).sort((a, b) => a - b)).toEqual([
      4, 4, 8, 8
    ])
  })

  it('expands terrain quads with derived normals, UVs, colors and light', () => {
    const input = mesh()
    // Corner B (u1, v0) sits at light 1; the others are unoccluded.
    northQuad(input.quads, 0, 0, 0xff & ~(0b10 << 2))
    const result = voxelModelGeometry(
      input,
      [block],
      new Map(),
      () => 7,
      () => 0
    )
    const expanded = expandQuadRecords(input.quads)
    expect([...result.positions]).toEqual([...expanded.positions])
    expect([...result.normals]).toEqual([0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1])
    const vertexAt = (x: number, y: number) =>
      [0, 1, 2, 3].find(
        vertex => result.positions[vertex * 3] === x && result.positions[vertex * 3 + 1] === y
      )!
    // North UVs run along -x and +y.
    expect([result.uvs[vertexAt(16, 16) * 2], result.uvs[vertexAt(16, 16) * 2 + 1]]).toEqual([
      -16, 16
    ])
    expect(result.colors[vertexAt(16, 0) * 4 + 3]).toBe(85)
    expect(result.colors[vertexAt(0, 0) * 4 + 3]).toBe(255)
    expect([...result.indices]).toEqual([0, 1, 2, 0, 2, 3])
    expect([...result.slots]).toEqual([7, 7, 7, 7])
  })

  it('retains fallbacks for old uploads with no instance positions', () => {
    const input = mesh()
    delete input.modelInstances
    const result = voxelModelGeometry(
      input,
      [block],
      new Map([[0, model]]),
      () => 7,
      () => 0
    )
    expect(result.indices).toHaveLength(6)
    expect([...result.modelUvs]).toEqual([0, 0, 0, 0])
  })

  it('gives double-sided surfaces separate inward normals and reversed winding', () => {
    const doubleSided: BlockModelDefinition = {
      ...definition,
      geometry: {
        ...definition.geometry,
        bones: [
          {
            name: 'root',
            cubes: [
              {
                origin: [-8, 0, -8],
                size: [16, 8, 16],
                uv: { up: { uv: [0, 0], uv_size: [16, 16] } }
              }
            ]
          }
        ]
      },
      materials: { '*': { texture: 'custom/top', doubleSided: true } }
    }
    const result = voxelModelGeometry(
      mesh(),
      [block],
      new Map([
        [0, { definition: doubleSided, geometry: compileBedrockGeometry(doubleSided.geometry) }]
      ]),
      () => 0,
      () => 3
    )
    expect(result.indices).toHaveLength(12)
    expect(result.positions).toHaveLength(8 * 3)
    expect([...result.positions.slice(12)]).toEqual([...result.positions.slice(0, 12)])
    for (let vertex = 0; vertex < 4; vertex++) {
      expect(result.normals[vertex * 3 + 1]).toBe(1)
      expect(result.normals[(vertex + 4) * 3 + 1]).toBe(-1)
    }
    for (let triangle = 0; triangle < result.indices.length; triangle += 3) {
      const [a, b, c] = [...result.indices.slice(triangle, triangle + 3)].map(index =>
        new Vector3().fromArray(result.positions, index * 3)
      )
      const outward = new Vector3().subVectors(b!, a!).cross(new Vector3().subVectors(c!, a!))
      const normal = new Vector3().fromArray(result.normals, result.indices[triangle]! * 3)
      expect(outward.dot(normal)).toBeGreaterThan(0)
    }
  })

  it('retains outward culling when a custom transformation mirrors the model', () => {
    const mirrored: BlockModelDefinition = {
      ...definition,
      transform: {
        translation: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [-1, 1, 1],
        rotationPivot: [0, 0, 0],
        scalePivot: [0, 0, 0]
      }
    }
    const result = voxelModelGeometry(
      mesh(),
      [block],
      new Map([[0, { definition: mirrored, geometry: model.geometry }]]),
      () => 0,
      () => 1
    )
    for (let triangle = 0; triangle < result.indices.length; triangle += 3) {
      const [a, b, c] = [...result.indices.slice(triangle, triangle + 3)].map(index =>
        new Vector3().fromArray(result.positions, index * 3)
      )
      const outward = new Vector3().subVectors(b!, a!).cross(new Vector3().subVectors(c!, a!))
      const normal = new Vector3().fromArray(result.normals, result.indices[triangle]! * 3)
      expect(outward.dot(normal)).toBeGreaterThan(0)
    }
  })
})
