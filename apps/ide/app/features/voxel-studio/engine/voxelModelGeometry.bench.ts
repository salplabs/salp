import { afterAll, describe, test } from 'vitest'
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
  ModelRuns,
  regionModel,
  MODEL_INSTANCE_THRESHOLD,
  terrainQuads,
  voxelModelGeometry
} from './voxelModelGeometry'
import type { StudioBlock } from './studioTypes'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

// Times preparing the geometry of 6,144 lanterns or stone blocks. Compile, bake and
// fixture allocation are outside timing. The packed path includes grouping,
// translation bounds and cell writes. GPU upload and draw time are excluded.
const TERRAIN_QUADS = 6144
const options = { time: 250, warmupTime: 100, iterations: 20 }
const block: StudioBlock = { name: 'minecraft:lantern', states: {}, version: 1 }
const stone: StudioBlock = { name: 'minecraft:stone', states: {}, version: 1 }
await loadVanillaModelFixture()
const definition = resolveVanillaBlockModel(block)
if (!definition) throw new Error('The voxel benchmark needs the bundled lantern model.')
const compiled = { definition, geometry: compileBedrockGeometry(definition.geometry) }
const template = bakeVoxelModel(compiled, block, () => 2)
const baked = [regionModel(template)]
const models = new Map([[0, compiled]])
const runs = new ModelRuns()
function group(mesh: VoxelGpuMesh, models: typeof baked) {
  const data = mesh.modelInstances!.runs
  runs.reset(data.length / 2)
  for (let i = 0, start = 0; i < data.length; i += 2) {
    const id = data[i]!,
      count = data[i + 1]!
    runs.add(models[id]!, id, start, count)
    start += count * 3
  }
}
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
      : count < MODEL_INSTANCE_THRESHOLD
        ? 'terrain quads + sparse model merge'
        : 'terrain quads + cached instancing'
    test(name, async ({ bench }) => {
      await bench(name, () => {
        group(mesh, baked)
        const terrain = terrainQuads(mesh, runs, () => 1)
        consumed = terrain.quads.length
        if (!count) return
        if (count < MODEL_INSTANCE_THRESHOLD) {
          consumed += mergeBakedVoxelModels(runs, mesh.modelInstances!.cells).indices.length
          return
        }
        const output = new Int16Array(count * 3)
        runs.writeCells(baked[0]!, mesh.modelInstances!.cells, output)
        consumed += output.length + runs.maxX + runs.lastChanged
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
const sparseBaked = variants.map((variant, index) =>
  regionModel(bakeVoxelModel(compiled, variant, () => index + 2))
)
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
      group(sparseMesh, sparseBaked)
      consumed =
        terrainQuads(sparseMesh, runs, () => 1).quads.length +
        mergeBakedVoxelModels(runs, sparseMesh.modelInstances!.cells).indices.length
    }).run(options)
  })
})

afterAll(() => {
  // Keep the generated results observable without retaining every allocation.
  if (!Number.isFinite(consumed)) throw new Error('Invalid voxel benchmark result.')
})
