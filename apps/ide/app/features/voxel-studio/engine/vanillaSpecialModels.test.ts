import { beforeAll, describe, expect, it } from 'vitest'
import {
  compileBedrockGeometry,
  compiledFaces,
  type BedrockGeometry
} from '@salplabs/model-viewer/core'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { resolveVanillaBlockModel } from './vanillaBlockModels'
import { bakeVoxelModel } from './voxelModelGeometry'
import type { StudioBlock } from './studioTypes'
import { vanillaTemplates } from '~/features/shared/vanillaModelCatalog'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

beforeAll(loadVanillaModelFixture)

const VANILLA_TEXTURE = /^textures\/(?:blocks|entity)\/[\w/]+$/

const HEAD_SHEET_SIZES: Record<string, [number, number]> = {
  'textures/entity/skulls/skeleton': [64, 32],
  'textures/entity/skulls/wither_skeleton': [64, 32],
  'textures/entity/skulls/zombie': [64, 32],
  'textures/entity/skulls/creeper': [64, 32],
  'textures/entity/steve': [64, 64],
  'textures/entity/piglin/piglin': [64, 64],
  'textures/entity/dragon/dragon': [256, 256]
}

function block(name: string, states: Record<string, unknown> = {}): StudioBlock {
  return { name: `minecraft:${name}`, states, version: 0 }
}

function resolve(name: string, states: Record<string, unknown> = {}) {
  const result = resolveVanillaBlockModel(block(name, states))
  expect(result, name).not.toBeNull()
  return result!
}

function check(name: string, states: Record<string, unknown> = {}) {
  const definition = resolve(name, states)
  const geometry = compileBedrockGeometry(definition.geometry)
  expect(geometry.diagnostics, name).toEqual([])
  expect(geometry.indices.length, name).toBeGreaterThan(0)
  for (const primitive of compiledFaces(geometry)) {
    const material = definition.materials[primitive.materialInstance ?? '*']
    expect(material, `${name}:${primitive.materialInstance}`).toBeDefined()
    expect(material!.texture, `${name}:${material!.texture}`).toMatch(VANILLA_TEXTURE)
  }
  const baked = bakeVoxelModel({ definition, geometry }, block(name, states), () => 1)
  expect(Array.from(baked.positions).every(Number.isFinite), name).toBe(true)
  return geometry
}

describe('special block geometry coverage', () => {
  it('compiles every reference template through the shared entity compiler', () => {
    for (const [name, entry] of Object.entries(vanillaTemplates())) {
      const geometry = compileBedrockGeometry(entry.geometry as BedrockGeometry)
      expect(geometry.diagnostics, name).toEqual([])
      expect(geometry.indices.length, name).toBeGreaterThan(0)
      for (const primitive of compiledFaces(geometry))
        expect(entry.textures, name).toHaveProperty(primitive.materialInstance ?? '*')
      for (const texture of Object.values(entry.textures)) {
        if (
          ['texture', 'wall', 'bottom', 'top', 'side', 'wool'].some(
            slot => texture === `textures/blocks/${slot}`
          )
        )
          continue
        expect(texture, `${name}:${texture}`).toMatch(VANILLA_TEXTURE)
      }
    }
  })

  it('resolves complete geometry and bundled materials for missing special families', () => {
    for (const name of [
      'anvil',
      'chipped_anvil',
      'damaged_anvil',
      'bell',
      'grindstone',
      'stonecutter_block',
      'brewing_stand',
      'cauldron',
      'hopper',
      'lectern',
      'campfire',
      'soul_campfire',
      'enchanting_table',
      'daylight_detector',
      'composter',
      'scaffolding',
      'heavy_core',
      'end_portal_frame',
      'dragon_egg',
      'sniffer_egg',
      'turtle_egg',
      'sea_pickle',
      'cocoa',
      'bamboo',
      'cactus',
      'azalea',
      'flowering_azalea',
      'big_dripleaf',
      'small_dripleaf_block',
      'spore_blossom',
      'chorus_plant',
      'chorus_flower',
      'small_amethyst_bud',
      'medium_amethyst_bud',
      'large_amethyst_bud',
      'amethyst_cluster',
      'sculk_sensor',
      'calibrated_sculk_sensor',
      'sculk_shrieker',
      'sunflower',
      'lilac',
      'rose_bush',
      'peony',
      'tall_grass',
      'large_fern',
      'pitcher_crop',
      'pitcher_plant',
      'torchflower_crop',
      'wheat',
      'carrots',
      'potatoes',
      'beetroot',
      'nether_wart',
      'sweet_berry_bush',
      'melon_stem',
      'pumpkin_stem',
      'kelp',
      'cave_vines',
      'cave_vines_body_with_berries',
      'cave_vines_head_with_berries',
      'twisting_vines',
      'weeping_vines',
      'vine',
      'glow_lichen',
      'sculk_vein',
      'hanging_roots',
      'seagrass',
      'nether_sprouts',
      'waterlily',
      'pink_petals',
      'fire',
      'soul_fire',
      'pointed_dripstone',
      'rail',
      'golden_rail',
      'detector_rail',
      'activator_rail',
      'unpowered_repeater',
      'powered_repeater',
      'unpowered_comparator',
      'powered_comparator',
      'tripwire_hook',
      'lever',
      'standing_sign',
      'wall_sign',
      'oak_hanging_sign',
      'fence_gate',
      'oak_fence_gate'
    ])
      check(name)
  })

  it('covers all wood signs/gates and live/dead coral variants', () => {
    for (const wood of [
      'oak',
      'spruce',
      'birch',
      'jungle',
      'acacia',
      'dark_oak',
      'crimson',
      'warped',
      'mangrove',
      'bamboo',
      'cherry',
      'pale_oak'
    ]) {
      for (const type of ['standing_sign', 'wall_sign', 'hanging_sign', 'fence_gate'])
        check(`${wood}_${type}`)
    }
    for (const color of ['tube', 'brain', 'bubble', 'fire', 'horn'])
      for (const dead of ['', 'dead_']) {
        for (const kind of ['', '_fan', '_wall_fan']) check(`${dead}${color}_coral${kind}`)
      }
  })

  it('selects Bedrock state variants for gates, anvils, bells and dripleaves', () => {
    expect(check('fence_gate', { open_bit: 1 }).bounds).not.toEqual(check('fence_gate').bounds)
    expect(resolve('anvil', { damage: 'very_damaged' }).materials.top?.texture).toContain(
      'anvil_top_damaged_2'
    )
    for (const attachment of ['standing', 'hanging', 'side', 'multiple'])
      check('bell', { attachment })
    for (const big_dripleaf_tilt of ['none', 'partial_tilt', 'full_tilt'])
      check('big_dripleaf', { big_dripleaf_head: 1, big_dripleaf_tilt })
    expect(check('big_dripleaf', { big_dripleaf_head: 0 }).elements.count).toBeLessThan(
      check('big_dripleaf').elements.count
    )
    expect(check('small_dripleaf_block', { upper_block_bit: 1 }).bounds).not.toEqual(
      check('small_dripleaf_block').bounds
    )
    for (const name of [
      'bamboo',
      'sunflower',
      'lilac',
      'rose_bush',
      'peony',
      'tall_grass',
      'large_fern',
      'pitcher_crop'
    ])
      check(name, { upper_block_bit: 1, growth: 4, bamboo_leaf_size: 'large_leaves' })
    for (let growth = 0; growth < 8; growth++)
      for (const name of [
        'wheat',
        'carrots',
        'potatoes',
        'beetroot',
        'sweet_berry_bush',
        'melon_stem',
        'pumpkin_stem'
      ])
        check(name, { growth })
    for (let rail_direction = 0; rail_direction < 10; rail_direction++)
      for (const name of ['rail', 'golden_rail', 'detector_rail', 'activator_rail'])
        check(name, { rail_direction, rail_data_bit: 1 })
  })

  it('orients current amethyst block-face states like their legacy facing directions', () => {
    const directions = ['down', 'up', 'north', 'south', 'west', 'east']
    for (const name of [
      'small_amethyst_bud',
      'medium_amethyst_bud',
      'large_amethyst_bud',
      'amethyst_cluster'
    ]) {
      for (const [facing_direction, face] of directions.entries()) {
        const legacy = check(name, { facing_direction })
        for (const stateName of ['minecraft:block_face', 'block_face']) {
          const current = check(name, { [stateName]: face })
          expect(current.positions, `${name}:${face}`).toEqual(legacy.positions)
          expect(current.normals, `${name}:${face}`).toEqual(legacy.normals)
        }
      }
      expect(
        resolve(name, { 'minecraft:block_face': 'north', facing_direction: 1 }).geometry
      ).toEqual(resolve(name, { facing_direction: 2 }).geometry)
    }
  })

  it('uses canonical inventory geometry while preserving neighbor-dependent world meshes', () => {
    const library: WorldBlockLibrary = {
      diagnostics: [],
      textures: {},
      blocks: Object.fromEntries(
        ['oak_fence', 'cobblestone_wall', 'oak_slab', 'oak_stairs', 'white_carpet'].map(name => [
          `minecraft:${name}`,
          {
            identifier: `minecraft:${name}`,
            texture: 'textures/blocks/stone',
            faceTextures: {},
            source: 'vanilla' as const,
            supported: true
          }
        ])
      ),
      // Served by the Rust shape source with the library.
      inventoryShapes: {
        'minecraft:oak_fence': [
          [6, 0, 0, 10, 16, 4],
          [6, 0, 12, 10, 16, 16]
        ],
        'minecraft:cobblestone_wall': [[4, 0, 4, 12, 16, 12]],
        'minecraft:oak_slab': [[0, 0, 0, 16, 8, 16]],
        'minecraft:oak_stairs': [[0, 0, 0, 16, 8, 16]],
        'minecraft:white_carpet': [[0, 0, 0, 16, 1, 16]]
      }
    }
    for (const name of [
      'oak_fence',
      'cobblestone_wall',
      'oak_slab',
      'oak_stairs',
      'white_carpet'
    ]) {
      expect(resolveVanillaBlockModel(block(name), library)).toBeNull()
      const result = resolveVanillaBlockModel(block(name), library, true)!
      expect(result, name).not.toBeNull()
      expect(compileBedrockGeometry(result.geometry).indices.length).toBeGreaterThan(0)
      // The IDE keeps no shape of its own: without served shapes there is none.
      expect(
        resolveVanillaBlockModel(block(name), { ...library, inventoryShapes: {} }, true),
        name
      ).toBeNull()
    }
  })

  it('renders entire doors, beds and dripleaves as inventory items', () => {
    for (const [name, extent] of [
      ['oak_door', 32],
      ['bed', 32],
      ['small_dripleaf_block', 30],
      ['large_fern', 32],
      ['sunflower', 32],
      ['pitcher_plant', 32]
    ] as const) {
      const definition = resolveVanillaBlockModel(block(name), null, true)!
      const geometry = compileBedrockGeometry(definition.geometry)
      expect(geometry.diagnostics).toEqual([])
      const axis = name === 'bed' ? 2 : 1
      if (name === 'pitcher_plant' || name === 'sunflower')
        expect(geometry.bounds.max[1]).toBeGreaterThan(24)
      else expect(geometry.bounds.max[axis]! - geometry.bounds.min[axis]!, name).toBeCloseTo(extent)
      for (const primitive of compiledFaces(geometry))
        expect(
          definition.materials[primitive.materialInstance!],
          `${name}:${primitive.materialInstance}`
        ).toBeDefined()
    }
    const sloped = resolveVanillaBlockModel(block('rail', { rail_direction: 2 }), null, true)!
    const railBounds = compileBedrockGeometry(sloped.geometry).bounds
    expect(railBounds.max[1] - railBounds.min[1]).toBe(0)
    const shelf = resolveVanillaBlockModel(block('oak_shelf'), null, true)!
    expect(shelf.geometry.bones![0]).toMatchObject({ name: 'orientation', rotation: [0, 180, 0] })
  })

  it('uses Bedrock string states and face masks for plants, eggs and surface growth', () => {
    for (const double_plant_type of ['sunflower', 'syringa', 'grass', 'fern', 'rose', 'paeonia'])
      check('double_plant', { double_plant_type, upper_block_bit: 1 })
    expect(check('turtle_egg', { turtle_egg_count: 'four_egg' }).elements.count).toBe(4)
    for (const name of ['glow_lichen', 'sculk_vein', 'resin_clump']) {
      const single = check(name, { multi_face_direction_bits: 1 })
      expect(single.bounds.max[1]).toBeCloseTo(0.1)
      expect(check(name, { multi_face_direction_bits: 4 }).bounds.min[2]).toBeCloseTo(7.9)
      expect(check(name, { multi_face_direction_bits: 63 }).indices.length).toBe(
        single.indices.length * 6
      )
    }
    for (const name of [
      'beacon',
      'dragon_head',
      'piglin_head',
      'skeleton_skull',
      'wither_skeleton_skull',
      'zombie_head',
      'creeper_head',
      'player_head',
      'standing_banner',
      'wall_banner',
      'red_shulker_box',
      'decorated_pot',
      'conduit',
      'leaf_litter',
      'wildflowers',
      'frog_spawn',
      'portal',
      'end_portal',
      'oak_shelf'
    ])
      check(name)
    for (const cauldron_liquid of ['water', 'lava', 'powder_snow'])
      for (let fill_level = 0; fill_level < 7; fill_level++)
        check('cauldron', { cauldron_liquid, fill_level })
    for (let rehydration_level = 0; rehydration_level < 4; rehydration_level++)
      check('dried_ghast', { rehydration_level })
    for (let composter_fill_level = 0; composter_fill_level <= 8; composter_fill_level++)
      check('composter', { composter_fill_level })
    for (const prefix of ['', 'exposed_', 'weathered_', 'oxidized_', 'waxed_', 'waxed_oxidized_'])
      check(`${prefix}copper_golem_statue`)
    check('cactus_flower')
    for (const name of ['farmland', 'grass_path', 'dirt_path', 'snow_layer']) check(name)
    for (let height = 0; height < 8; height++)
      expect(check('snow_layer', { height }).bounds.max[1]).toBe((height + 1) * 2)
    for (const hanging of [false, true])
      for (const dripstone_thickness of ['tip', 'frustum', 'middle', 'base', 'merge'])
        check('pointed_dripstone', { hanging, dripstone_thickness })
    for (const tip of [false, true]) check('pale_hanging_moss', { tip })
    expect(check('bamboo', { bamboo_stalk_thickness: 'thick' }).bounds.max[0]).toBeGreaterThan(
      check('bamboo', { bamboo_stalk_thickness: 'thin' }).bounds.max[0]
    )
  })

  it('keeps shell sheets and pot face rectangles separate from item sprites', () => {
    const conduit = resolve('conduit')
    expect(conduit.materials['*']).toMatchObject({
      texture: 'textures/blocks/conduit_base',
      firstFrame: false
    })
    expect(compileBedrockGeometry(conduit.geometry).textureSize).toEqual([24, 12])
    const pot = resolve('decorated_pot')
    expect(compileBedrockGeometry(pot.geometry).textureSize).toEqual([32, 32])
    const cubes = pot.geometry.bones![0]!.cubes!
    expect(cubes[0]!.uv).toMatchObject({
      south: { uv: [2, 0], uv_size: [28, 32], material_instance: 'side' }
    })
    expect(cubes[1]!.uv).toMatchObject({
      up: { uv: [16, 8], uv_size: [-8, -8], material_instance: 'base' }
    })
    for (const name of [
      'skeleton_skull',
      'wither_skeleton_skull',
      'zombie_head',
      'creeper_head',
      'player_head',
      'piglin_head',
      'dragon_head'
    ]) {
      const definition = resolve(name)
      const texture = Object.values(definition.materials)[0]!.texture
      expect(compileBedrockGeometry(definition.geometry).textureSize, name).toEqual(
        HEAD_SHEET_SIZES[texture]
      )
    }
  })

  it('keeps imported element rotations in viewer coordinates', () => {
    const lectern = check('lectern')
    const tilted = compiledFaces(lectern)
      .filter(face => face.direction === 'up')
      .map(face => lectern.normals.slice(face.vertexStart * 3, face.vertexStart * 3 + 3))
      .find(normal => Math.abs(normal[2]!) > 0.1)!
    expect(tilted[1]).toBeGreaterThan(0.9)
    expect(tilted[2]).toBeLessThan(-0.3)
    for (let facing_direction = 0; facing_direction < 6; facing_direction++) {
      check('piston_arm_collision', { facing_direction })
      check('sticky_piston_arm_collision', { facing_direction })
    }
    const headBlock = block('skeleton_skull', { facing_direction: 2 })
    const head = resolve('skeleton_skull', headBlock.states)
    const baked = bakeVoxelModel(
      { definition: head, geometry: compileBedrockGeometry(head.geometry) },
      headBlock,
      () => 1
    )
    const ys = Array.from(baked.positions).filter((_, i) => i % 3 === 1)
    const zs = Array.from(baked.positions).filter((_, i) => i % 3 === 2)
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([4, 12])
    expect([Math.min(...zs), Math.max(...zs)]).toEqual([8, 16])
    expect(check('wall_sign', { facing_direction: 2 }).bounds.max[2]).toBeCloseTo(8)
  })
})
