import { afterAll, describe, test } from 'vitest'
import { BufferAttribute, BufferGeometry, InstancedMesh, Matrix4, MeshBasicMaterial } from 'three'
import { compileBedrockGeometry } from '@salpland/model-viewer/core'
import {
  packModelInstances,
  writeRectQuad,
  type VoxelGpuMesh,
  type VoxelModelInstance
} from '@salpland/ide-runtime/protocol'
import { resolveVanillaBlockModel } from './vanillaBlockModels'
import {
  bakeVoxelModel,
  mergeBakedVoxelModels,
  modelPlacements,
  terrainQuads,
  voxelModelGeometry
} from './voxelModelGeometry'
import type { StudioBlock } from './studioTypes'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

// Times preparing the geometry of 6,144 lanterns or stone blocks. Compile, bake and
// fixture allocation are outside timing; WebGL upload, rendering and bounds
// calculation are excluded. InstancedMesh allocation and matrix writes are timed.
const TERRAIN_QUADS = 6144
const options = { time: 250, warmupTime: 100, iterations: 20 }
const block: StudioBlock = { name: 'minecraft:lantern', states: {}, version: 1 }
const stone: StudioBlock = { name: 'minecraft:stone', states: {}, version: 1 }
await loadVanillaModelFixture()
const definition = resolveVanillaBlockModel(block)
if (!definition) throw new Error('The voxel benchmark needs the bundled lantern model.')
const compiled = { definition, geometry: compileBedrockGeometry(definition.geometry) }
const template = bakeVoxelModel(compiled, block, () => 2)
const baked = new Map([[0, template]])
const models = new Map([[0, compiled]])
const sharedGeometry = new BufferGeometry()
sharedGeometry.setAttribute('position', new BufferAttribute(template.positions, 3))
sharedGeometry.setAttribute(
  'normal',
  new BufferAttribute(template.normals, 3, template.normalsNormalized)
)
sharedGeometry.setAttribute('uv', new BufferAttribute(template.uvs, 2))
sharedGeometry.setAttribute('color', new BufferAttribute(template.colors, 4, true))
sharedGeometry.setAttribute('textureSlot', new BufferAttribute(template.slots, 1))
sharedGeometry.setAttribute('modelUv', new BufferAttribute(template.modelUvs, 1))
sharedGeometry.setIndex(new BufferAttribute(template.indices, 1))
const material = new MeshBasicMaterial()
let consumed = 0

function createMesh(count: number, variantCount = 1): VoxelGpuMesh {
  const quadCount = TERRAIN_QUADS + count * 6
  const quads = new Uint32Array(quadCount * 4)
  const rect = new Int16Array(5)
  const light = Uint8Array.of(0xff)
  for (let quad = 0; quad < quadCount; quad++) {
    // North faces: plane z, then x and y.
    rect.set([(Math.floor(quad / 32) % 32) * 16, (quad % 32) * 16, Math.floor(quad / 1024) * 16])
    rect[3] = rect[4] = 16
    writeRectQuad(quads, quad, 4, rect, light, 0)
  }
  const groups: VoxelGpuMesh['groups'] = [
    {
      paletteIndex: variantCount,
      direction: 'north',
      materialClass: 0,
      color: 0,
      firstQuad: 0,
      quadCount: TERRAIN_QUADS
    }
  ]
  const instances: VoxelModelInstance[] = []
  const perVariant = count / variantCount
  for (let variant = 0; variant < variantCount && count; variant++) {
    groups.push({
      paletteIndex: variant,
      direction: 'north',
      materialClass: 0,
      color: 0,
      firstQuad: TERRAIN_QUADS + variant * perVariant * 6,
      quadCount: perVariant * 6
    })
    for (let item = 0; item < perVariant; item++) {
      const index = variant * perVariant + item
      instances.push({
        x: index % 16,
        y: Math.floor(index / 256),
        z: Math.floor(index / 16) % 16,
        paletteIndex: variant
      })
    }
  }
  return {
    quads,
    groups,
    modelInstances: packModelInstances(instances)
  }
}

for (const count of [0, 1, 256, 4096]) {
  const mesh = createMesh(count)
  const replaced = new Set(count ? [0] : [])
  const resolved = count ? models : new Map()
  describe(`24,576 terrain vertices + ${count} lantern${count === 1 ? '' : 's'}`, () => {
    // The existing assembler remains the reference for expanded geometry;
    // no historical implementation is copied into this benchmark.
    test('expanded geometry reference', async ({ bench }) => {
      await bench('expanded geometry reference', () => {
        consumed = voxelModelGeometry(
          mesh,
          [block, stone],
          resolved,
          () => 1,
          () => 2
        ).indices.length
      }).run(options)
    })

    const name = !count
      ? 'terrain quads'
      : count < 8
        ? 'terrain quads + sparse model merge'
        : 'terrain quads + cached instancing'
    test(name, async ({ bench }) => {
      await bench(name, () => {
        const terrain = terrainQuads(mesh, replaced, () => 1)
        consumed = terrain.quads.length
        if (!count) return
        if (count < 8) {
          consumed += mergeBakedVoxelModels(modelPlacements(mesh.modelInstances), baked).indices
            .length
          return
        }
        const instanceMesh = new InstancedMesh(sharedGeometry, material, count)
        const matrix = new Matrix4()
        const { cells } = mesh.modelInstances!
        for (let index = 0; index < count; index++) {
          const [x, y, z] = [cells[index * 3]!, cells[index * 3 + 1]!, cells[index * 3 + 2]!]
          matrix.makeTranslation(x * 16, y * 16, z * 16)
          instanceMesh.setMatrixAt(index, matrix)
        }
        consumed += instanceMesh.instanceMatrix.array.length
      }).run(options)
    })
  })
}

const variants = Array.from({ length: 64 }, (_, variant): StudioBlock => ({
  ...block,
  states: { 'bench:variant': variant }
}))
const sparseMesh = createMesh(256, variants.length)
const sparseModels = new Map(variants.map((_variant, index) => [index, compiled]))
const sparseBaked = new Map(
  variants.map((variant, index) => [index, bakeVoxelModel(compiled, variant, () => index + 2)])
)
const sparseReplaced = new Set(sparseModels.keys())
describe('64 sparse model variants × 4 placements', () => {
  test('expanded geometry reference', async ({ bench }) => {
    await bench('expanded geometry reference', () => {
      consumed = voxelModelGeometry(
        sparseMesh,
        [...variants, stone],
        sparseModels,
        () => 1,
        () => 2
      ).indices.length
    }).run(options)
  })
  test('terrain quads + one sparse model merge', async ({ bench }) => {
    await bench('terrain quads + one sparse model merge', () => {
      consumed =
        terrainQuads(sparseMesh, sparseReplaced, () => 1).quads.length +
        mergeBakedVoxelModels(modelPlacements(sparseMesh.modelInstances), sparseBaked).indices
          .length
    }).run(options)
  })
})

afterAll(() => {
  sharedGeometry.dispose()
  material.dispose()
  // Keep the generated results observable without retaining every allocation.
  if (!Number.isFinite(consumed)) throw new Error('Invalid voxel benchmark result.')
})
