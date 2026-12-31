#!/usr/bin/env node
/** Import reference cuboids as ordinary Bedrock geometry, using pinned Mojang client archives. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dataDirectory } from '@salplabs/data'
import AdmZip from 'adm-zip'
import { readUtf8 } from './files.mjs'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const CLIENT_SHA1 = 'a7e5a6024bfd3cd614625aa05629adf760020304'
const MODERN_CLIENT_SHA1 = 'ce92fd8d1b2460c41ceda07ae7b3fe863a80d045'
const OUT = join(dataDirectory(), 'bedrock/studio/voxel/specialModels.json')
const FACES = ['up', 'down', 'north', 'south', 'east', 'west']

const MODELS =
  `anvil chipped_anvil damaged_anvil bell_floor bell_wall bell_ceiling bell_between_walls
grindstone stonecutter brewing_stand cauldron hopper hopper_side lectern campfire campfire_off soul_campfire
enchanting_table daylight_detector daylight_detector_inverted composter scaffolding_stable scaffolding_unstable heavy_core beacon
end_portal_frame end_portal_frame_filled dragon_egg sniffer_egg_not_cracked sniffer_egg_slightly_cracked sniffer_egg_very_cracked
azalea flowering_azalea big_dripleaf big_dripleaf_stem big_dripleaf_partial_tilt big_dripleaf_full_tilt
small_dripleaf_bottom small_dripleaf_top spore_blossom cactus chorus_plant chorus_flower chorus_flower_dead
bamboo1_age0 bamboo1_age1 bamboo_small_leaves bamboo_large_leaves
sea_pickle two_sea_pickles three_sea_pickles four_sea_pickles
turtle_egg two_turtle_eggs three_turtle_eggs four_turtle_eggs
slightly_cracked_turtle_egg two_slightly_cracked_turtle_eggs three_slightly_cracked_turtle_eggs four_slightly_cracked_turtle_eggs
very_cracked_turtle_egg two_very_cracked_turtle_eggs three_very_cracked_turtle_eggs four_very_cracked_turtle_eggs
cocoa_stage0 cocoa_stage1 cocoa_stage2
small_amethyst_bud medium_amethyst_bud large_amethyst_bud amethyst_cluster
sculk_sensor_inactive sculk_sensor_active calibrated_sculk_sensor_inactive calibrated_sculk_sensor_active sculk_shrieker
rail rail_corner rail_raised_ne rail_raised_sw powered_rail powered_rail_on powered_rail_raised_ne powered_rail_raised_sw
powered_rail_on_raised_ne powered_rail_on_raised_sw detector_rail detector_rail_on detector_rail_raised_ne detector_rail_raised_sw
detector_rail_on_raised_ne detector_rail_on_raised_sw activator_rail activator_rail_on activator_rail_raised_ne activator_rail_raised_sw
activator_rail_on_raised_ne activator_rail_on_raised_sw
lever lever_on tripwire_hook tripwire_hook_on tripwire_hook_attached tripwire_hook_attached_on
repeater_1tick repeater_2tick repeater_3tick repeater_4tick repeater_1tick_on repeater_2tick_on repeater_3tick_on repeater_4tick_on
comparator comparator_on comparator_subtract comparator_on_subtract
template_fence_gate template_fence_gate_open template_fence_gate_wall template_fence_gate_wall_open
sunflower_bottom sunflower_top lilac_bottom lilac_top rose_bush_bottom rose_bush_top peony_bottom peony_top
tall_grass_bottom tall_grass_top large_fern_bottom large_fern_top
pitcher_crop_bottom_stage_0 pitcher_crop_bottom_stage_1 pitcher_crop_bottom_stage_2 pitcher_crop_bottom_stage_3 pitcher_crop_bottom_stage_4
pitcher_crop_top_stage_3 pitcher_crop_top_stage_4 torchflower_crop_stage0 torchflower_crop_stage1
lily_pad vine glow_lichen sculk_vein hanging_roots nether_sprouts kelp kelp_plant seagrass tall_seagrass_bottom tall_seagrass_top
cave_vines cave_vines_lit cave_vines_plant cave_vines_plant_lit twisting_vines twisting_vines_plant weeping_vines weeping_vines_plant
pink_petals_1 pink_petals_2 pink_petals_3 pink_petals_4
fire_floor0 soul_fire_floor0 pointed_dripstone_up_tip pointed_dripstone_up_frustum pointed_dripstone_up_middle pointed_dripstone_up_base
pointed_dripstone_down_tip pointed_dripstone_down_frustum pointed_dripstone_down_middle pointed_dripstone_down_base
pointed_dripstone_up_tip_merge pointed_dripstone_down_tip_merge
piston piston_base sticky_piston piston_head piston_head_sticky
redstone_dust_dot pale_hanging_moss pale_hanging_moss_tip pale_moss_carpet
water_cauldron_level1 water_cauldron_level2 water_cauldron_full lava_cauldron
powder_snow_cauldron_level1 powder_snow_cauldron_level2 powder_snow_cauldron_full
farmland farmland_moist dirt_path snow_height2 snow_height4 snow_height6 snow_height8 snow_height10 snow_height12 snow_height14 snow_block
`
    .trim()
    .split(/\s+/)
for (const dead of ['', 'dead_'])
  for (const color of ['tube', 'brain', 'bubble', 'fire', 'horn'])
    for (const kind of ['', '_fan', '_wall_fan']) MODELS.push(`${dead}${color}_coral${kind}`)
for (const [crop, count] of [
  ['wheat', 8],
  ['carrots', 4],
  ['potatoes', 4],
  ['beetroots', 4],
  ['nether_wart', 3],
  ['sweet_berry_bush', 4],
  ['pumpkin_stem', 8],
  ['melon_stem', 8]
])
  for (let stage = 0; stage < count; stage++) MODELS.push(`${crop}_stage${stage}`)
for (let level = 1; level < 8; level++) MODELS.push(`composter_contents${level}`)
MODELS.push('composter_contents_ready')
for (const wood of ['bamboo', 'cherry'])
  for (const suffix of ['', '_open', '_wall', '_wall_open'])
    MODELS.push(`${wood}_fence_gate${suffix}`)
MODELS.push('bamboo_fence_inventory')
const MODERN_MODELS = Array.from({ length: 4 }, (_, level) => `dried_ghast_hydration_${level}`)
MODERN_MODELS.push('cactus_flower')
for (const plant of ['leaf_litter', 'wildflowers'])
  for (let level = 1; level <= 4; level++) MODERN_MODELS.push(`${plant}_${level}`)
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
])
  MODERN_MODELS.push(`${wood}_shelf_inventory`)

const ALIASES = {
  anvil: 'anvil_base',
  anvil_top: 'anvil_top_damaged_0',
  chipped_anvil_top: 'anvil_top_damaged_1',
  damaged_anvil_top: 'anvil_top_damaged_2',
  big_dripleaf_side: 'big_dripleaf_side1',
  big_dripleaf_tip: 'big_dripleaf_side2',
  bamboo_stalk: 'bamboo_stem',
  bamboo_small_leaves: 'bamboo_small_leaf',
  bamboo_large_leaves: 'bamboo_leaf',
  stonecutter_bottom: 'stonecutter2_bottom',
  stonecutter_side: 'stonecutter2_side',
  stonecutter_top: 'stonecutter2_top',
  stonecutter_saw: 'stonecutter2_saw',
  dark_oak_planks: 'planks_big_oak',
  oak_planks: 'planks_oak',
  dark_oak_log: 'log_big_oak',
  end_portal_frame_side: 'endframe_side',
  end_portal_frame_top: 'endframe_top',
  end_portal_frame_eye: 'endframe_eye',
  stone_bricks: 'stonebrick',
  lily_pad: 'waterlily',
  turtle_egg: 'turtle_egg_not_cracked',
  rail: 'rail_normal',
  rail_corner: 'rail_normal_turned',
  powered_rail: 'rail_golden',
  powered_rail_on: 'rail_golden_powered',
  detector_rail: 'rail_detector',
  detector_rail_on: 'rail_detector_powered',
  activator_rail: 'rail_activator',
  activator_rail_on: 'rail_activator_powered',
  redstone_torch: 'redstone_torch_on',
  repeater: 'repeater_off',
  comparator: 'comparator_off',
  kelp_plant: 'kelp_b',
  kelp: 'kelp_a',
  cave_vines: 'cave_vines_head',
  cave_vines_lit: 'cave_vines_head_berries',
  cave_vines_plant: 'cave_vines_body',
  cave_vines_plant_lit: 'cave_vines_body_berries',
  campfire_fire: 'campfire',
  soul_campfire_fire: 'soul_campfire',
  melon_stem: 'melon_stem_disconnected',
  pumpkin_stem: 'pumpkin_stem_disconnected',
  smooth_stone: 'stone_slab_top',
  tripwire: 'trip_wire',
  tripwire_hook: 'trip_wire_source',
  twisting_vines: 'twisting_vines_bottom',
  twisting_vines_plant: 'twisting_vines_base',
  torchflower_crop_stage0: 'torchflower_crop_stage_0',
  torchflower_crop_stage1: 'torchflower_crop_stage_1',
  tall_seagrass_bottom: 'seagrass_doubletall_bottom_a',
  tall_seagrass_top: 'seagrass_doubletall_top_a',
  pale_hanging_moss: 'pale_hanging_moss_middle',
  pale_moss_carpet: 'pale_moss',
  piston_top: 'piston_top_normal',
  redstone_dust_dot: 'redstone_dust_cross',
  redstone_dust_overlay: 'redstone_dust_cross',
  water_still: 'water_still_grey',
  composter_compost: 'compost',
  composter_ready: 'compost_ready',
  pointed_dripstone_up_tip_merge: 'pointed_dripstone_up_merge',
  pointed_dripstone_down_tip_merge: 'pointed_dripstone_down_merge',
  dirt_path_top: 'grass_path_top',
  dirt_path_side: 'grass_path_side',
  farmland: 'farmland_dry',
  farmland_moist: 'farmland_wet'
}
for (const [name, bedrock] of [
  ['sunflower', 'sunflower'],
  ['lilac', 'syringa'],
  ['peony', 'paeonia'],
  ['rose_bush', 'rose'],
  ['tall_grass', 'grass'],
  ['large_fern', 'fern']
])
  for (const part of ['bottom', 'top', 'front', 'back'])
    ALIASES[`${name}_${part}`] = `double_plant_${bedrock}_${part}`
for (const [crop, count] of [
  ['wheat', 8],
  ['carrots', 4],
  ['potatoes', 4],
  ['nether_wart', 3],
  ['cocoa', 3],
  ['beetroots', 4]
])
  for (let stage = 0; stage < count; stage++)
    ALIASES[`${crop}_stage${stage}`] = `${crop}_stage_${stage}`
for (const [plant, color] of [
  ['tube', 'blue'],
  ['brain', 'pink'],
  ['bubble', 'purple'],
  ['fire', 'red'],
  ['horn', 'yellow']
])
  for (const dead of ['', 'dead_'])
    for (const fan of ['', '_fan'])
      ALIASES[`${dead}${plant}_coral${fan}`] =
        `coral_${fan ? 'fan' : 'plant'}_${color}${dead ? '_dead' : ''}`
for (let level = 0; level < 4; level++)
  for (const [java, bedrock] of [
    ['bottom', 'bottom'],
    ['top', 'top'],
    ['east', 'right'],
    ['west', 'left'],
    ['north', 'front'],
    ['south', 'back'],
    ['tentacles', 'tentacles']
  ])
    ALIASES[`dried_ghast_hydration_${level}_${java}`] = `dried_ghast_state_${level + 1}_${bedrock}`

export function referenceModel(name, archive, ancestors = new Set()) {
  name = name.replace(/^minecraft:/, '').replace(/^block\//, '')
  if (ancestors.has(name)) throw new Error(`Cyclic model parent: ${name}`)
  const entry = archive.getEntry(`assets/minecraft/models/block/${name}.json`)
  if (!entry) throw new Error(`Missing reference model: ${name}`)
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(entry.getData()))
  const parent = data.parent
    ? referenceModel(data.parent, archive, new Set([...ancestors, name]))
    : {}
  return { ...parent, ...data, textures: { ...parent.textures, ...data.textures } }
}

/** Match Java element defaults before reflecting X into authored Bedrock coordinates. */
export function convertReferenceModel(name, data) {
  const cubes = [],
    materials = {}
  for (const element of data.elements ?? []) {
    const lo = [...element.from],
      hi = [...element.to],
      rotation = element.rotation
    if (rotation?.rescale) {
      const axis = 'xyz'.indexOf(rotation.axis),
        scale = 1 / Math.cos((rotation.angle * Math.PI) / 180)
      for (let index = 0; index < 3; index++)
        if (index !== axis) {
          const pivot = rotation.origin[index]
          lo[index] = pivot + (lo[index] - pivot) * scale
          hi[index] = pivot + (hi[index] - pivot) * scale
        }
    }
    const cube = {
      origin: [8 - hi[0], lo[1], lo[2] - 8],
      size: hi.map((value, index) => value - lo[index]),
      uv: {}
    }
    if (rotation) {
      const pivot = rotation.origin,
        axis = 'xyz'.indexOf(rotation.axis)
      cube.pivot = [8 - pivot[0], pivot[1], pivot[2] - 8]
      cube.rotation = [0, 0, 0]
      cube.rotation[axis] = rotation.angle * (axis === 0 || axis === 1 ? -1 : 1)
    }
    for (const [face, config] of Object.entries(element.faces)) {
      const [x, y, z] = element.from,
        [X, Y, Z] = element.to
      const uv =
        config.uv ??
        {
          down: [x, 16 - Z, X, 16 - z],
          up: [x, z, X, Z],
          north: [16 - X, 16 - Y, 16 - x, 16 - y],
          south: [x, 16 - Y, X, 16 - y],
          west: [z, 16 - Y, Z, 16 - y],
          east: [16 - Z, 16 - Y, 16 - z, 16 - y]
        }[face]
      const slot = config.texture.replace(/^#+/, '')
      let texture = data.textures?.[config.texture] ?? config.texture
      const visited = new Set()
      while (texture.startsWith('#') && !visited.has(texture)) {
        visited.add(texture)
        texture = data.textures?.[texture.slice(1)] ?? texture.slice(1)
      }
      texture = texture.replace(/^minecraft:/, '').replace(/^block\//, '')
      materials[slot] = `textures/blocks/${ALIASES[texture] ?? texture}`
      const [u0, v0, u1, v1] = uv,
        inverted = face === 'up' || face === 'down'
      cube.uv[face] = {
        uv: inverted ? [u1, v1] : [u0, v0],
        uv_size: inverted ? [u0 - u1, v0 - v1] : [u1 - u0, v1 - v0],
        material_instance: slot,
        ...(config.rotation ? { uv_rotation: config.rotation } : {})
      }
    }
    cubes.push(cube)
  }
  return {
    geometry: {
      description: {
        identifier: `geometry.salp.vanilla.${name}`,
        texture_width: 16,
        texture_height: 16
      },
      bones: [{ name: 'root', cubes }]
    },
    textures: materials
  }
}

function box(origin, size, slot) {
  return {
    origin,
    size,
    uv: Object.fromEntries(
      FACES.map(face => [
        face,
        {
          uv: ['up', 'down'].includes(face) ? [16, 16] : [0, 0],
          uv_size: ['up', 'down'].includes(face) ? [-16, -16] : [16, 16],
          material_instance: slot
        }
      ])
    )
  }
}

export function entityHead(geometry, names, offset, scale) {
  const bones = structuredClone(geometry.bones.filter(bone => names.includes(bone.name)))
  for (const bone of bones) {
    if (!names.includes(bone.parent)) delete bone.parent
    if (bone.pivot) bone.pivot = bone.pivot.map((value, axis) => (value + offset[axis]) * scale)
    for (const cube of bone.cubes ?? []) {
      if (Array.isArray(cube.uv) && scale !== 1) {
        const [u, v] = cube.uv,
          [w, h, d] = cube.size
        const rects = {
          east: [u, v + d, d, h],
          west: [u + d + w, v + d, d, h],
          up: [u + d + w, v + d, -w, -d],
          down: [u + d + 2 * w, v, -w, d],
          south: [u + 2 * d + w, v + d, w, h],
          north: [u + d, v + d, w, h]
        }
        cube.uv = Object.fromEntries(
          Object.entries(rects).map(([face, rect]) => [
            face,
            { uv: rect.slice(0, 2), uv_size: rect.slice(2), material_instance: 'skin' }
          ])
        )
      }
      cube.origin = cube.origin.map((value, axis) => (value + offset[axis]) * scale)
      cube.size = cube.size.map(value => value * scale)
      delete cube.inflate
    }
  }
  return bones
}

export function importModels(archive, modernArchive, samplesRoot) {
  const result = {}
  for (const name of [...new Set([...MODELS, ...MODERN_MODELS])].sort()) {
    result[name] = convertReferenceModel(
      name,
      referenceModel(name, MODERN_MODELS.includes(name) ? modernArchive : archive)
    )
  }
  function authored(key, cubes, textures, width = 16, height = 16) {
    result[key] = {
      geometry: {
        description: {
          identifier: `geometry.salp.vanilla.${key}`,
          texture_width: width,
          texture_height: height
        },
        bones: [{ name: 'root', cubes }]
      },
      textures
    }
  }
  for (const key of ['bell_floor', 'bell_wall', 'bell_ceiling', 'bell_between_walls']) {
    const body = box([-3, 6, -3], [6, 7, 6], 'bell_side'),
      lip = box([-4, 4, -4], [8, 2, 8], 'bell_side')
    body.uv.up.material_instance = 'bell_top'
    body.uv.down.material_instance = lip.uv.down.material_instance = 'bell_bottom'
    for (const face of ['north', 'south', 'east', 'west']) {
      Object.assign(body.uv[face], { uv: [1, 0], uv_size: [6, 7] })
      Object.assign(lip.uv[face], { uv: [0, 7], uv_size: [8, 2] })
    }
    for (const face of ['up', 'down']) {
      Object.assign(body.uv[face], { uv: [7, 7], uv_size: [-6, -6] })
      Object.assign(lip.uv[face], { uv: [8, 8], uv_size: [-8, -8] })
    }
    result[key].geometry.bones[0].cubes.push(body, lip)
    for (const slot of ['bell_top', 'bell_side', 'bell_bottom'])
      result[key].textures[slot] = `textures/blocks/${slot}`
  }
  function signBoard(origin, size) {
    const cube = box(origin, size, 'skin')
    const rects = {
      north: [2, 2, 24, 12],
      south: [28, 2, 24, 12],
      west: [0, 2, 2, 12],
      east: [26, 2, 2, 12],
      up: [26, 2, -24, -2],
      down: [50, 2, -24, -2]
    }
    for (const [face, [u, v, w, h]] of Object.entries(rects))
      cube.uv[face] = { uv: [u, v], uv_size: [w, h], material_instance: 'skin' }
    return cube
  }
  const post = box([-2 / 3, 0, -2 / 3], [4 / 3, 9, 4 / 3], 'skin')
  for (const face of FACES)
    post.uv[face] = { uv: [0, 16], uv_size: [2, 12], material_instance: 'skin' }
  authored(
    'standing_sign',
    [signBoard([-8, 9, -2 / 3], [16, 8, 4 / 3]), post],
    { skin: 'textures/entity/sign' },
    64,
    32
  )
  authored(
    'wall_sign',
    [signBoard([-8, 4, 8 - 4 / 3], [16, 8, 4 / 3])],
    { skin: 'textures/entity/sign' },
    64,
    32
  )
  const board = box([-7, 0, -1], [14, 10, 2], 'skin')
  for (const face of FACES)
    board.uv[face] = { uv: [2, 14], uv_size: [14, 10], material_instance: 'skin' }
  const chains = [-6, 5].map(x => ({
    ...box([x, 10, 0], [3, 6, 0], 'skin'),
    uv: Object.fromEntries(
      ['north', 'south'].map(face => [
        face,
        { uv: [0, 6], uv_size: [3, 6], material_instance: 'skin' }
      ])
    )
  }))
  authored('hanging_sign', [board, ...chains], { skin: 'textures/entity/oak_hanging_sign' }, 64, 32)
  const support = box([-8, 14, -2], [16, 2, 4], 'skin')
  for (const face of FACES)
    support.uv[face] = { uv: [4, 0], uv_size: [16, 4], material_instance: 'skin' }
  authored(
    'wall_hanging_sign',
    [board, ...chains, support],
    { skin: 'textures/entity/oak_hanging_sign' },
    64,
    32
  )
  authored(
    'conduit',
    [{ origin: [-3, 5, -3], size: [6, 6, 6], uv: [0, 0] }],
    { '*': 'textures/blocks/conduit_base' },
    24,
    12
  )
  const pot = box([-7, 0, -7], [14, 16, 14], 'side')
  for (const face of ['north', 'south', 'east', 'west'])
    Object.assign(pot.uv[face], { uv: [2, 0], uv_size: [28, 32] })
  pot.uv.up = { uv: [14, 27], uv_size: [-14, -14], material_instance: 'base' }
  pot.uv.down = { uv: [28, 27], uv_size: [-14, -14], material_instance: 'base' }
  const neck = box([-4, 16, -4], [8, 3, 8], 'base')
  for (const [face, u] of [
    ['north', 0],
    ['east', 8],
    ['south', 16],
    ['west', 24]
  ])
    Object.assign(neck.uv[face], { uv: [u, 8], uv_size: [8, 3] })
  Object.assign(neck.uv.up, { uv: [16, 8], uv_size: [-8, -8] })
  Object.assign(neck.uv.down, { uv: [24, 8], uv_size: [-8, -8] })
  authored(
    'decorated_pot',
    [pot, neck],
    { side: 'textures/blocks/decorated_pot_side', base: 'textures/blocks/decorated_pot_base' },
    32,
    32
  )
  const skull = { origin: [-4, 0, -4], size: [8, 8, 8], uv: [0, 0] }
  authored('skull', [skull], { '*': 'textures/entity/skulls/skeleton' }, 64, 32)
  authored('head', [skull], { '*': 'textures/entity/steve' }, 64, 64)
  authored(
    'shulker',
    [
      { origin: [-8, 0, -8], size: [16, 8, 16], uv: [0, 28] },
      { origin: [-8, 4, -8], size: [16, 12, 16], uv: [0, 0] }
    ],
    { '*': 'textures/entity/shulker/shulker_undyed' },
    64,
    64
  )
  const cloth = box([-20 / 3, 3, -1], [40 / 3, 80 / 3, 1], 'cloth'),
    bannerTextures = {
      cloth: 'textures/blocks/wool_colored_white',
      wood: 'textures/blocks/planks_oak'
    }
  authored(
    'standing_banner',
    [
      cloth,
      box([-2 / 3, 0, -2 / 3], [4 / 3, 28, 4 / 3], 'wood'),
      box([-7, 28, -1], [14, 4 / 3, 4 / 3], 'wood')
    ],
    bannerTextures
  )
  authored('wall_banner', [cloth, box([-7, 28, -1], [14, 4 / 3, 4 / 3], 'wood')], bannerTextures)
  authored(
    'surface',
    [
      {
        origin: [-8, 0.1, -8],
        size: [16, 0, 16],
        uv: Object.fromEntries(
          ['up', 'down'].map(face => [
            face,
            { uv: [16, 16], uv_size: [-16, -16], material_instance: 'texture' }
          ])
        )
      }
    ],
    { texture: 'textures/blocks/frogspawn' }
  )
  authored(
    'portal',
    [
      {
        origin: [-8, 0, 0],
        size: [16, 16, 0],
        uv: Object.fromEntries(
          ['north', 'south'].map(face => [
            face,
            { uv: [0, 0], uv_size: [16, 16], material_instance: 'texture' }
          ])
        )
      }
    ],
    { texture: 'textures/blocks/portal' }
  )
  for (const [entity, key, names, offset, scale, skin] of [
    ['ender_dragon', 'dragon_head', ['head', 'jaw'], [0, -16, 8], 0.5, 'dragon/dragon'],
    ['piglin', 'piglin_head', ['head', 'leftear', 'rightear'], [0, -24, 0], 1, 'piglin/piglin']
  ]) {
    const geometry = JSON.parse(
      readUtf8(join(samplesRoot, `resource_pack/models/entity/${entity}.geo.json`))
    )['minecraft:geometry'][0]
    authored(
      key,
      [],
      { [scale !== 1 ? 'skin' : '*']: `textures/entity/${skin}` },
      geometry.description.texture_width,
      geometry.description.texture_height
    )
    result[key].geometry.bones = entityHead(geometry, names, offset, scale)
  }
  const golem = JSON.parse(
    readUtf8(join(samplesRoot, 'resource_pack/models/entity/copper_golem.geo.json'))
  )['minecraft:geometry'][0]
  result.copper_golem_statue = {
    geometry: golem,
    textures: { '*': 'textures/entity/copper_golem/copper_golem' }
  }
  return result
}

/** Every static material must exist as a PNG or TGA in the reference Bedrock samples resource pack. */
export function validateMaterials(result, samplesRoot) {
  const placeholders = new Set(
    ['texture', 'wall', 'bottom', 'top', 'side', 'wool'].map(slot => `textures/blocks/${slot}`)
  )
  const missing = [
    ...new Set(Object.values(result).flatMap(entry => Object.values(entry.textures)))
  ]
    .filter(
      path =>
        !placeholders.has(path) &&
        !['.png', '.tga'].some(extension =>
          existsSync(join(samplesRoot, 'resource_pack', `${path}${extension}`))
        )
    )
    .sort()
  if (missing.length) throw new Error(`Missing reference pack textures: ${JSON.stringify(missing)}`)
}

function pinnedArchive(path, hash, version) {
  const bytes = readFileSync(path)
  if (createHash('sha1').update(bytes).digest('hex') !== hash)
    throw new Error(`Expected the official ${version} client archive`)
  return new AdmZip(bytes)
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) {
    console.log(
      'Usage: node apps/ide/build/importVoxelModels.mjs <1.21.4-client.jar> <bedrock-samples> <1.21.9-client.jar>'
    )
    return
  }
  if (argv.length !== 3)
    throw new Error(
      'Expected a 1.21.4 client archive, Bedrock samples checkout and 1.21.9 client archive; use --help.'
    )
  const archive = pinnedArchive(resolve(argv[0]), CLIENT_SHA1, '1.21.4')
  const modern = pinnedArchive(resolve(argv[2]), MODERN_CLIENT_SHA1, '1.21.9')
  const samplesRoot = resolve(argv[1])
  const result = importModels(archive, modern, samplesRoot)
  validateMaterials(result, samplesRoot)
  // One model per line keeps the generated reference catalog reviewable.
  writeFileSync(
    OUT,
    `{\n${Object.entries(result)
      .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      .join(',\n')}\n}\n`
  )
  console.log(`Imported ${Object.keys(result).length} models; all static material paths resolve`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
