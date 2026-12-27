import type { Vec3 } from '@salpland/model-viewer/core'
import type { WorldBlockLibrary } from '@salpland/ide-runtime/protocol'
import type { BlockModelDefinition, BlockModelMaterial } from './blockModels'
import type { StudioBlock } from './studioTypes'
import { vanillaModelCatalogLoaded, vanillaTemplates } from '~/features/shared/vanillaModelCatalog'
import { combineBlockModelParts } from './blockModelParts'
import { inventoryShapeModel } from './blockShapeModels'

const NORTH_YAW: Record<string, number> = { north: 0, east: 90, south: 180, west: 270 }
const WOODS = [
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
]

function state(block: StudioBlock, key: string): unknown {
  return block.states[key] ?? block.states[`minecraft:${key}`]
}

function flag(block: StudioBlock, key: string): boolean {
  return [true, 1, '1', 'true'].includes(state(block, key) as boolean)
}

function count(block: StudioBlock, key: string, max: number, fallback = 0): number {
  const value = Number(state(block, key) ?? fallback)
  return Number.isFinite(value) ? Math.max(0, Math.min(max, Math.trunc(value))) : fallback
}

function yaw(block: StudioBlock): number {
  const cardinal = state(block, 'cardinal_direction')
  if (typeof cardinal === 'string' && cardinal in NORTH_YAW) return NORTH_YAW[cardinal]!
  if (state(block, 'direction') !== undefined)
    return [180, 270, 0, 90][count(block, 'direction', 3)]!
  const facing = state(block, 'facing_direction')
  return typeof facing === 'string'
    ? (NORTH_YAW[facing] ?? 0)
    : (({ 2: 0, 3: 180, 4: 270, 5: 90 } as Record<number, number>)[Number(facing)] ?? 0)
}

function model(
  key: string,
  rotation: Vec3 = [0, 0, 0],
  textures: Record<string, string> = {}
): BlockModelDefinition | null {
  const template = vanillaTemplates()[key]
  if (!template) return null
  const geometry = rotation.some(Boolean)
    ? {
        ...template.geometry,
        bones: [
          { name: 'orientation', pivot: [0, 8, 0] as Vec3, rotation },
          ...template.geometry.bones!.map(bone =>
            bone.parent ? bone : { ...bone, parent: 'orientation' }
          )
        ]
      }
    : template.geometry
  return {
    geometry,
    materials: Object.fromEntries(
      Object.entries({ ...template.textures, ...textures }).map(([slot, texture]) => [
        slot,
        {
          texture,
          renderMethod: 'alpha_test',
          firstFrame:
            texture.startsWith('textures/blocks/') &&
            template.geometry.description?.texture_width ===
              template.geometry.description?.texture_height
        } satisfies BlockModelMaterial
      ])
    )
  }
}

function woodTexture(wood: string): string {
  if (wood === 'crimson' || wood === 'warped') return `textures/blocks/huge_fungus/${wood}_planks`
  return `textures/blocks/${['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'].includes(wood) ? `planks_${wood === 'dark_oak' ? 'big_oak' : wood}` : `${wood}_planks`}`
}

function headAttachment(
  definition: BlockModelDefinition,
  block: StudioBlock,
  distance = 4
): BlockModelDefinition {
  const facing = Number(state(block, 'facing_direction'))
  if (facing < 2 || facing > 5 || !Number.isInteger(facing)) return definition
  const d = distance / 16
  return {
    ...definition,
    transform: {
      translation: [
        facing === 4 ? -d : facing === 5 ? d : 0,
        0.25,
        facing === 2 ? d : facing === 3 ? -d : 0
      ],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      rotationPivot: [0, 0, 0],
      scalePivot: [0, 0, 0]
    }
  }
}

/** State selection only: all cuboids, planes, UVs and face slots live in JSON. */
export function resolveVanillaSpecialModel(
  block: StudioBlock,
  library: WorldBlockLibrary | null = null,
  inventory = false
): BlockModelDefinition | null {
  if (!vanillaModelCatalogLoaded()) return null
  if (block.name.includes(':') && !block.name.startsWith('minecraft:')) return null
  const name = block.name.replace(/^minecraft:/, '').replace(/^waxed_/, '')
  const rotation: Vec3 = [0, yaw(block), 0]
  if (name === 'anvil' || name === 'chipped_anvil' || name === 'damaged_anvil') {
    const damage = String(state(block, 'damage') ?? '')
    return model(
      name === 'anvil'
        ? damage === 'slightly_damaged'
          ? 'chipped_anvil'
          : damage === 'very_damaged'
            ? 'damaged_anvil'
            : 'anvil'
        : name,
      [0, yaw(block) + 180, 0]
    )
  }
  if (name === 'bell') {
    const attachment = state(block, 'attachment')
    return model(
      `bell_${({ standing: 'floor', hanging: 'ceiling', side: 'wall', multiple: 'between_walls' } as Record<string, string>)[String(attachment)] ?? 'floor'}`,
      [0, yaw(block) + (attachment === 'side' || attachment === 'multiple' ? -90 : 0), 0]
    )
  }
  if (name === 'fence_gate' || name.endsWith('_fence_gate')) {
    const wood = name === 'fence_gate' ? 'oak' : name.slice(0, -11)
    if (!WOODS.includes(wood)) return null
    const suffix = `${flag(block, 'in_wall_bit') ? '_wall' : ''}${flag(block, 'open_bit') ? '_open' : ''}`
    return model(
      `${wood === 'bamboo' || wood === 'cherry' ? `${wood}_fence_gate` : 'template_fence_gate'}${suffix}`,
      [0, (yaw(block) + 180) % 360, 0],
      wood === 'bamboo' || wood === 'cherry' ? {} : { texture: woodTexture(wood) }
    )
  }
  if (name.includes('sign')) {
    let wood = name
      .replace(/_(?:standing_sign|wall_sign|hanging_sign|sign)$/, '')
      .replace('darkoak', 'dark_oak')
    if (name === 'standing_sign' || name === 'wall_sign') wood = 'oak'
    if (!WOODS.includes(wood)) return null
    const hanging = name.endsWith('_hanging_sign')
    const wall =
      name.endsWith('wall_sign') ||
      (hanging && !flag(block, 'hanging') && state(block, 'facing_direction') !== undefined)
    const texture = hanging
      ? `${wood}_hanging_sign`
      : ((
          {
            oak: 'sign',
            dark_oak: 'sign_darkoak',
            spruce: 'sign_spruce',
            birch: 'sign_birch',
            jungle: 'sign_jungle',
            acacia: 'sign_acacia',
            crimson: 'sign_crimson',
            warped: 'sign_warped'
          } as Record<string, string>
        )[wood] ?? `${wood}_sign`)
    return model(
      hanging
        ? wall
          ? 'wall_hanging_sign'
          : 'hanging_sign'
        : wall
          ? 'wall_sign'
          : 'standing_sign',
      [0, wall ? yaw(block) : count(block, 'ground_sign_direction', 15) * 22.5, 0],
      { skin: `textures/entity/${texture}` }
    )
  }
  if (name === 'big_dripleaf') {
    const tilt = String(state(block, 'big_dripleaf_tilt') ?? 'none')
    return model(
      !flag(block, 'big_dripleaf_head') && state(block, 'big_dripleaf_head') !== undefined
        ? 'big_dripleaf_stem'
        : tilt === 'full_tilt'
          ? 'big_dripleaf_full_tilt'
          : tilt === 'partial_tilt'
            ? 'big_dripleaf_partial_tilt'
            : 'big_dripleaf',
      rotation
    )
  }
  if (name === 'small_dripleaf_block' || name === 'small_dripleaf')
    return model(
      flag(block, 'upper_block_bit') ? 'small_dripleaf_top' : 'small_dripleaf_bottom',
      rotation
    )
  if (name === 'grindstone') {
    const attachment = state(block, 'attachment')
    return model('grindstone', [
      attachment === 'hanging' ? 180 : attachment === 'side' ? 90 : 0,
      yaw(block) + (attachment === 'hanging' ? 180 : 0),
      0
    ])
  }
  if (name === 'stonecutter_block') return model('stonecutter', rotation)
  if (name === 'grass_path' || name === 'dirt_path') return model('dirt_path')
  if (name === 'farmland')
    return model(count(block, 'moisturized_amount', 7) === 7 ? 'farmland_moist' : 'farmland')
  if (name === 'snow_layer')
    return model(
      count(block, 'height', 7) === 7
        ? 'snow_block'
        : `snow_height${(count(block, 'height', 7) + 1) * 2}`
    )
  if (name === 'hopper')
    return model(
      Number(state(block, 'facing_direction') ?? 0) >= 2 ? 'hopper_side' : 'hopper',
      rotation
    )
  if (name === 'campfire' || name === 'soul_campfire')
    return model(flag(block, 'extinguished') ? 'campfire_off' : name, rotation)
  if (name === 'end_portal_frame')
    return model(flag(block, 'end_portal_eye_bit') ? 'end_portal_frame_filled' : name, rotation)
  if (name === 'beacon') {
    const result = model(name)!
    result.materials.glass = { ...result.materials.glass!, renderMethod: 'blend' }
    return result
  }
  if (name === 'dried_ghast')
    return model(`dried_ghast_hydration_${count(block, 'rehydration_level', 3)}`, rotation)
  if (name.endsWith('copper_golem_statue')) {
    const oxidation = name.replace(/copper_golem_statue$/, '').replace(/_$/, '')
    return model('copper_golem_statue', rotation, {
      '*': `textures/entity/copper_golem/copper_golem${oxidation ? `_${oxidation}` : ''}`
    })
  }
  if (name === 'composter') {
    const level = count(block, 'composter_fill_level', 8)
    return level
      ? combineBlockModelParts([
          { model: model(name)! },
          { model: model(level === 8 ? 'composter_contents_ready' : `composter_contents${level}`)! }
        ])
      : model(name)
  }
  if (name === 'dragon_head' || name === 'piglin_head')
    return headAttachment(model(name, rotation)!, block, name === 'dragon_head' ? 1 : 4)
  if (name === 'skull' || name.endsWith('_head') || name.endsWith('_skull')) {
    const skin = (
      {
        skull: 'skulls/skeleton',
        skeleton_skull: 'skulls/skeleton',
        wither_skeleton_skull: 'skulls/wither_skeleton',
        zombie_head: 'skulls/zombie',
        creeper_head: 'skulls/creeper',
        player_head: 'steve',
        piglin_head: 'piglin/piglin'
      } as Record<string, string>
    )[name]
    if (skin)
      return headAttachment(
        model(name === 'player_head' ? 'head' : 'skull', rotation, {
          '*': `textures/entity/${skin}`
        })!,
        block
      )
  }
  if (name === 'standing_banner' || name === 'wall_banner')
    return model(name, [
      0,
      name === 'standing_banner' ? count(block, 'ground_sign_direction', 15) * 22.5 : yaw(block),
      0
    ])
  if (name.endsWith('shulker_box')) {
    const color =
      name === 'shulker_box' || name === 'undyed_shulker_box'
        ? 'undyed'
        : name.replace(/_shulker_box$/, '').replace('light_gray', 'silver')
    return model('shulker', [0, 0, 0], { '*': `textures/entity/shulker/shulker_${color}` })
  }
  if (name === 'cauldron') {
    const level = count(block, 'fill_level', 6)
    if (!level) return model(name)
    const liquid = state(block, 'cauldron_liquid')
    const result = model(
      liquid === 'lava'
        ? 'lava_cauldron'
        : `${liquid === 'powder_snow' ? 'powder_snow' : 'water'}_cauldron_${level <= 2 ? 'level1' : level <= 4 ? 'level2' : 'full'}`
    )!
    if (liquid !== 'lava' && liquid !== 'powder_snow')
      result.materials.content = { ...result.materials.content!, renderMethod: 'blend' }
    return result
  }
  if (name === 'scaffolding')
    return model(flag(block, 'stability_check') ? 'scaffolding_unstable' : 'scaffolding_stable')
  if (name === 'cocoa')
    return model(`cocoa_stage${count(block, 'age', 2)}`, [0, yaw(block) + 180, 0])
  if (name === 'sea_pickle')
    return model(
      ['sea_pickle', 'two_sea_pickles', 'three_sea_pickles', 'four_sea_pickles'][
        count(block, 'cluster_count', 3)
      ]!
    )
  if (name === 'turtle_egg') {
    const eggCount = state(block, 'turtle_egg_count')
    const amount = ['', 'two_', 'three_', 'four_'][
      typeof eggCount === 'string'
        ? Math.max(0, ['one_egg', 'two_egg', 'three_egg', 'four_egg'].indexOf(eggCount))
        : count(block, 'turtle_egg_count', 3)
    ]!
    const crack =
      ({ cracked: 'slightly_cracked_', max_cracked: 'very_cracked_' } as Record<string, string>)[
        String(state(block, 'cracked_state'))
      ] ?? ''
    return model(`${amount}${crack}turtle_egg${amount ? 's' : ''}`)
  }
  if (name === 'sniffer_egg')
    return model(
      `sniffer_egg_${({ cracked: 'slightly_cracked', max_cracked: 'very_cracked' } as Record<string, string>)[String(state(block, 'cracked_state'))] ?? 'not_cracked'}`
    )
  if (/^(?:small|medium|large)_amethyst_bud$/.test(name) || name === 'amethyst_cluster') {
    const blockFace = state(block, 'block_face')
    const facing =
      blockFace === undefined
        ? Number(state(block, 'facing_direction') ?? 1)
        : ['down', 'up', 'north', 'south', 'west', 'east'].indexOf(String(blockFace))
    return model(
      name,
      facing === 0
        ? [180, 0, 0]
        : facing === 2
          ? [90, 0, 0]
          : facing === 3
            ? [-90, 0, 0]
            : facing === 4
              ? [0, 0, 90]
              : facing === 5
                ? [0, 0, -90]
                : [0, 0, 0]
    )
  }
  if (name === 'sculk_sensor' || name === 'calibrated_sculk_sensor')
    return model(
      `${name}_${count(block, 'sculk_sensor_phase', 2) === 1 ? 'active' : 'inactive'}`,
      rotation
    )
  if (name === 'pointed_dripstone')
    return model(
      `pointed_dripstone_${flag(block, 'hanging') ? 'down' : 'up'}_${String(state(block, 'dripstone_thickness') ?? 'tip').replace('merge', 'tip_merge')}`
    )
  if (name === 'bamboo') {
    const thickness = state(block, 'bamboo_stalk_thickness')
    const stalk = model(
      `bamboo1_age${thickness === 'thick' ? 1 : thickness === 'thin' ? 0 : count(block, 'age_bit', 1)}`
    )!
    const leaves = state(block, 'bamboo_leaf_size')
    const leaf =
      leaves === 'large_leaves'
        ? model('bamboo_large_leaves')
        : leaves === 'small_leaves'
          ? model('bamboo_small_leaves')
          : null
    return leaf
      ? {
          ...stalk,
          geometry: {
            ...stalk.geometry,
            bones: [
              ...stalk.geometry.bones!,
              ...leaf.geometry.bones!.map(bone => ({ ...bone, name: `leaves_${bone.name}` }))
            ]
          },
          materials: { ...stalk.materials, ...leaf.materials }
        }
      : stalk
  }
  const doublePlant =
    name === 'double_plant'
      ? ((
          {
            sunflower: 'sunflower',
            syringa: 'lilac',
            grass: 'tall_grass',
            fern: 'large_fern',
            rose: 'rose_bush',
            paeonia: 'peony'
          } as Record<string, string>
        )[String(state(block, 'double_plant_type'))] ?? 'sunflower')
      : name
  if (
    ['sunflower', 'lilac', 'rose_bush', 'peony', 'tall_grass', 'large_fern'].includes(doublePlant)
  )
    return model(`${doublePlant}_${flag(block, 'upper_block_bit') ? 'top' : 'bottom'}`)
  if (name === 'pitcher_crop' || name === 'pitcher_plant')
    return model(
      `pitcher_crop_${flag(block, 'upper_block_bit') ? 'top' : 'bottom'}_stage_${count(block, 'growth', 4, name === 'pitcher_plant' ? 4 : 0)}`
    )
  if (name === 'torchflower_crop')
    return model(`torchflower_crop_stage${count(block, 'growth', 1)}`)
  const crop = ({ beetroot: 'beetroots' } as Record<string, string>)[name] ?? name
  if (
    [
      'wheat',
      'carrots',
      'potatoes',
      'beetroots',
      'nether_wart',
      'sweet_berry_bush',
      'pumpkin_stem',
      'melon_stem'
    ].includes(crop)
  ) {
    let growth = count(
      block,
      crop === 'nether_wart' ? 'age' : 'growth',
      crop === 'nether_wart' ? 3 : 7
    )
    if (['carrots', 'potatoes', 'beetroots'].includes(crop))
      growth = [0, 0, 1, 1, 2, 2, 2, 3][growth]!
    if (crop === 'nether_wart') growth = [0, 1, 1, 2][growth]!
    if (crop === 'sweet_berry_bush') growth = Math.min(3, growth)
    return model(`${crop}_stage${growth}`)
  }
  if (name === 'seagrass')
    return model(
      state(block, 'sea_grass_type') === 'double_top'
        ? 'tall_seagrass_top'
        : state(block, 'sea_grass_type') === 'double_bot'
          ? 'tall_seagrass_bottom'
          : 'seagrass'
    )
  if (name === 'pale_hanging_moss')
    return model(
      state(block, 'tip') === undefined || flag(block, 'tip')
        ? 'pale_hanging_moss_tip'
        : 'pale_hanging_moss'
    )
  if (name === 'cave_vines_body_with_berries') return model('cave_vines_plant_lit')
  if (name === 'cave_vines_head_with_berries') return model('cave_vines_lit')
  if (name === 'waterlily') return model('lily_pad')
  if (name === 'pink_petals') return model(`pink_petals_${count(block, 'growth', 3) + 1}`, rotation)
  if (name === 'wildflowers' || name === 'leaf_litter')
    return model(`${name}_${count(block, 'growth', 3) + 1}`, rotation)
  if (name === 'frog_spawn' || name === 'redstone_wire' || name === 'trip_wire')
    return model('surface', [0, 0, 0], {
      texture: `textures/blocks/${name === 'redstone_wire' ? 'redstone_dust_cross' : name === 'frog_spawn' ? 'frogspawn' : name}`
    })
  if (name === 'end_portal')
    return model('surface', [0, 0, 0], { texture: 'textures/blocks/end_portal' })
  if (name === 'portal') {
    const result = model('portal', [0, state(block, 'portal_axis') === 'z' ? 90 : 0, 0])!
    result.materials.texture = { ...result.materials.texture!, renderMethod: 'blend' }
    return result
  }
  if (
    name === 'vine' ||
    name === 'glow_lichen' ||
    name === 'sculk_vein' ||
    name === 'resin_clump'
  ) {
    const multi = name !== 'vine'
    const bits = count(
      block,
      multi ? 'multi_face_direction_bits' : 'vine_direction_bits',
      multi ? 63 : 15
    )
    const rotations: Vec3[] = multi
      ? [
          [90, 0, 0],
          [-90, 0, 0],
          [0, 180, 0],
          [0, 270, 0],
          [0, 0, 0],
          [0, 90, 0]
        ]
      : [
          [0, 180, 0],
          [0, 270, 0],
          [0, 0, 0],
          [0, 90, 0]
        ]
    const parts = rotations.flatMap((rotation, index) =>
      bits & (1 << index)
        ? [
            {
              model: model(
                name === 'resin_clump' ? 'glow_lichen' : name,
                rotation,
                name === 'resin_clump' ? { glow_lichen: 'textures/blocks/resin_clump' } : {}
              )!
            }
          ]
        : []
    )
    return parts.length
      ? combineBlockModelParts(parts)
      : model(
          name === 'resin_clump' ? 'glow_lichen' : name,
          [0, 0, 0],
          name === 'resin_clump' ? { glow_lichen: 'textures/blocks/resin_clump' } : {}
        )
  }
  if (name.endsWith('_shelf') && WOODS.includes(name.slice(0, -6)))
    return model(`${name}_inventory`, rotation)
  if (name === 'fire' || name === 'soul_fire') return model(`${name}_floor0`)
  if (
    name === 'rail' ||
    name === 'golden_rail' ||
    name === 'detector_rail' ||
    name === 'activator_rail'
  ) {
    const direction = count(block, 'rail_direction', 9)
    const base = name === 'golden_rail' ? 'powered_rail' : name
    const powered = base !== 'rail' && flag(block, 'rail_data_bit') ? '_on' : ''
    const shape =
      direction >= 6 && base === 'rail'
        ? '_corner'
        : direction >= 2 && direction <= 5
          ? direction === 2 || direction === 4
            ? '_raised_ne'
            : '_raised_sw'
          : ''
    const angle = [0, 90, 90, 90, 0, 0, 0, 90, 180, 270][direction]!
    return model(`${base}${powered}${shape}`, [0, angle, 0])
  }
  if (/^(?:unpowered|powered)_repeater$/.test(name))
    return model(
      `repeater_${count(block, 'repeater_delay', 3) + 1}tick${name.startsWith('powered') ? '_on' : ''}`,
      rotation
    )
  if (/^(?:unpowered|powered)_comparator$/.test(name))
    return model(
      `comparator${name.startsWith('powered') ? '_on' : ''}${flag(block, 'output_subtract_bit') ? '_subtract' : ''}`,
      rotation
    )
  if (name === 'tripwire_hook')
    return model(
      `tripwire_hook${flag(block, 'attached_bit') ? '_attached' : ''}${flag(block, 'powered_bit') ? '_on' : ''}`,
      rotation
    )
  if (name === 'lever') {
    const facing = String(state(block, 'lever_direction') ?? 'up_north_south')
    return model(flag(block, 'open_bit') ? 'lever' : 'lever_on', [
      facing.startsWith('down')
        ? 180
        : ['north', 'south', 'east', 'west'].includes(facing)
          ? 90
          : 0,
      (NORTH_YAW[facing] ?? (facing.endsWith('east_west') ? 90 : 0)) +
        (facing.startsWith('down') ? 180 : 0),
      0
    ])
  }
  if (
    [
      'coral',
      'coral_fan',
      'coral_fan_dead',
      'coral_fan_hang',
      'coral_fan_hang2',
      'coral_fan_hang3'
    ].includes(name)
  ) {
    const color =
      (
        { blue: 'tube', pink: 'brain', purple: 'bubble', red: 'fire', yellow: 'horn' } as Record<
          string,
          string
        >
      )[String(state(block, 'coral_color'))] ?? 'tube'
    const wall = name.startsWith('coral_fan_hang')
    const wallColor =
      name === 'coral_fan_hang3'
        ? 'horn'
        : name === 'coral_fan_hang2'
          ? flag(block, 'coral_hang_type_bit')
            ? 'fire'
            : 'bubble'
          : flag(block, 'coral_hang_type_bit')
            ? 'brain'
            : 'tube'
    return model(
      `${name === 'coral_fan_dead' || flag(block, 'dead_bit') ? 'dead_' : ''}${wall ? wallColor : color}_coral${wall ? '_wall_fan' : name === 'coral' ? '' : '_fan'}`,
      wall
        ? [0, [270, 90, 0, 180][count(block, 'coral_direction', 3)]!, 0]
        : [0, count(block, 'coral_fan_direction', 1) * 90, 0]
    )
  }
  if (name.endsWith('_coral_wall_fan')) return model(name, rotation)
  if (inventory) {
    // Vanilla item models (`bamboo_fence_inventory`) win over shape boxes.
    const item = model(`${name}_inventory`)
    if (item) return item
  }
  if (
    ['piston', 'sticky_piston', 'piston_arm_collision', 'sticky_piston_arm_collision'].includes(
      name
    )
  ) {
    const facing = count(block, 'facing_direction', 5, 1)
    const key = name.endsWith('_arm_collision')
      ? name.startsWith('sticky')
        ? 'piston_head_sticky'
        : 'piston_head'
      : flag(block, 'extended')
        ? 'piston_base'
        : name
    return model(
      key,
      facing === 0
        ? [90, 0, 0]
        : facing === 1
          ? [-90, 0, 0]
          : [0, [0, 0, 0, 180, 270, 90][facing]!, 0]
    )
  }
  // Only exposed block identities may select a template. Generic templates
  // have placeholder slots that their callers above fill.
  if (
    ['piston_base', 'piston_head', 'piston_head_sticky'].includes(name) ||
    name.startsWith('template_')
  )
    return null
  return (
    model(name, ['lectern', 'stonecutter', 'hopper'].includes(name) ? rotation : [0, 0, 0]) ??
    // Placed box shapes stay in the native mesher; their inventory item is
    // the freestanding form from the same Rust shape source. As for placed
    // blocks, a vanilla model takes precedence over the boxes.
    (inventory ? inventoryShapeModel(block, library) : null)
  )
}
