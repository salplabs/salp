import type { BedrockGeometry, Vec3 } from '@salplabs/model-viewer/core'
import type { BlockModelDefinition, BlockModelMaterial } from './blockModels'
import type { StudioBlock } from './studioTypes'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { resolveVanillaSpecialModel } from './vanillaSpecialModels'
import { combineBlockModelParts } from './blockModelParts'
import { vanillaGeometries, vanillaModelCatalogLoaded } from '~/features/shared/vanillaModelCatalog'

/**
 * Vanilla special shapes are ordinary Bedrock entity geometry. The JSON holds
 * the cuboids, double-sided planes and per-face material/UV rectangles (served
 * by the language service from `bedrock/studio/voxel` of the data); this
 * adapter only selects state variants and rotates bones. There is no second
 * geometry compiler or special-block tessellator.
 *
 * UVs were checked against the bundled Mojang Bedrock terrain textures and
 * the official vanilla client model templates (1.21.4). Bedrock state encodings
 * are documented at https://learn.microsoft.com/minecraft/creator/reference/content/blockreference/examples/auxvaluetoblockstatemap
 * and https://github.com/pmmp/PocketMine-MP/blob/stable/src/data/bedrock/block/convert/property/ValueMappings.php.
 */
const COLORS =
  '(?:white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|cyan|purple|blue|brown|green|red|black)'
const CANDLE = new RegExp(`^(?:${COLORS}_)?candle(?:_cake)?$`)
const COPPER = '(?:(?:exposed|weathered|oxidized)_)?copper'
const LANTERN = new RegExp(`^(?:lantern|soul_lantern|${COPPER}_lantern)$`)
const CHAIN = new RegExp(`^(?:chain|iron_chain|${COPPER}_chain)$`)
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
const DOOR = new RegExp(`^(?:wooden|iron|${WOODS.join('|')}|${COPPER})_door$`)
const TRAPDOOR = new RegExp(`^(?:trapdoor|(?:iron|${WOODS.join('|')}|${COPPER})_trapdoor)$`)
const SOUTH_YAW: Record<string, number> = { south: 0, west: 90, north: 180, east: 270 }

function state(block: StudioBlock, name: string): unknown {
  return block.states[name] ?? block.states[`minecraft:${name}`]
}

function flag(block: StudioBlock, name: string): boolean {
  const value = state(block, name)
  return value === true || value === 1 || value === 'true' || value === '1'
}

function integer(block: StudioBlock, name: string, fallback: number, max: number): number {
  const value = Number(state(block, name) ?? fallback)
  return Number.isFinite(value) ? Math.min(max, Math.max(0, Math.trunc(value))) : fallback
}

/** Rotation is authored in Bedrock coordinates; the entity compiler reflects X. */
function oriented(geometry: BedrockGeometry, rotation: Vec3): BedrockGeometry {
  if (rotation.every(value => value === 0)) return geometry
  return {
    ...geometry,
    bones: [
      { name: 'orientation', pivot: [0, 8, 0], rotation },
      ...geometry.bones!.map(bone => (bone.parent ? bone : { ...bone, parent: 'orientation' }))
    ]
  }
}

function material(texture: string, firstFrame = false): BlockModelMaterial {
  return {
    texture: `textures/blocks/${texture}`,
    renderMethod: 'alpha_test',
    ...(firstFrame ? { firstFrame: true } : {})
  }
}

function single(
  model: string,
  texture: string,
  slot: string,
  rotation: Vec3 = [0, 0, 0],
  firstFrame = false
): BlockModelDefinition {
  return {
    geometry: oriented(vanillaGeometries()[model]!, rotation),
    materials: { [slot]: material(texture, firstFrame) }
  }
}

function doorTexture(name: string, upper: boolean): string {
  const wood = name.replace(/_door$/, '')
  if (wood === 'crimson' || wood === 'warped')
    return `huge_fungus/${wood}_door_${upper ? 'top' : 'lower'}`
  if (['wooden', 'oak', 'iron', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'].includes(wood)) {
    return `door_${wood === 'wooden' || wood === 'oak' ? 'wood' : wood}_${upper ? 'upper' : 'lower'}`
  }
  return `${wood}_door_${upper ? 'top' : 'bottom'}`
}

function trapdoorTexture(name: string): string {
  if (name === 'oak_trapdoor') return 'trapdoor'
  return /^(?:crimson|warped)_/.test(name) ? `huge_fungus/${name}` : name
}

function door(block: StudioBlock, name: string): BlockModelDefinition {
  const upper = flag(block, 'upper_block_bit')
  const right = flag(block, 'door_hinge_bit')
  const open = flag(block, 'open_bit')
  const half = upper ? 'top' : 'bottom'
  // Doors retain the legacy direction's SWNE encoding after the cardinal
  // migration. Their panel direction is a quarter-turn away from that state.
  const cardinal = state(block, 'cardinal_direction')
  const yaw =
    typeof cardinal === 'string' && cardinal in SOUTH_YAW
      ? SOUTH_YAW[cardinal]!
      : integer(block, 'direction', 0, 3) * 90
  return single(
    `door_${half}_${right ? 'right' : 'left'}${open ? '_open' : ''}`,
    doorTexture(name, upper),
    half,
    [0, yaw + (open ? (right ? -90 : 90) : 0), 0]
  )
}

function trapdoor(block: StudioBlock, name: string): BlockModelDefinition {
  const open = flag(block, 'open_bit')
  const top = flag(block, 'upside_down_bit') || state(block, 'vertical_half') === 'top'
  // A raised Bedrock trapdoor occupies west/east/north/south for 0/1/2/3.
  const cardinal = state(block, 'cardinal_direction')
  const yaw =
    typeof cardinal === 'string' && cardinal in SOUTH_YAW
      ? SOUTH_YAW[cardinal]!
      : [90, 270, 180, 0][integer(block, 'direction', 0, 3)]!
  const rotation: Vec3 = open && top ? [180, yaw + 180, 0] : [0, yaw, 0]
  return single(
    `trapdoor_${open ? 'open' : top ? 'top' : 'bottom'}`,
    trapdoorTexture(name),
    'texture',
    rotation
  )
}

function buttonTexture(name: string): string | null {
  if (name === 'stone_button') return 'stone'
  if (name === 'polished_blackstone_button') return 'polished_blackstone'
  const wood = name === 'wooden_button' ? 'oak' : name.replace(/_button$/, '')
  if (!WOODS.includes(wood)) return null
  if (wood === 'crimson' || wood === 'warped') return `huge_fungus/${wood}_planks`
  return ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'].includes(wood)
    ? `planks_${wood === 'dark_oak' ? 'big_oak' : wood}`
    : `${wood}_planks`
}

function horizontalFacing(block: StudioBlock): string {
  const cardinal = state(block, 'cardinal_direction')
  if (typeof cardinal === 'string' && cardinal in SOUTH_YAW) return cardinal
  const facing = state(block, 'facing_direction')
  if (typeof facing === 'string' && facing in SOUTH_YAW) return facing
  return (
    ({ 2: 'north', 3: 'south', 4: 'west', 5: 'east' } as Record<number, string>)[Number(facing)] ??
    'south'
  )
}

function chest(block: StudioBlock, name: string): BlockModelDefinition {
  const copper = name.includes('copper')
  const front = copper
    ? `${name}_inventory_front`
    : name === 'chest'
      ? 'chest_front'
      : `${name}_front`
  const base = name === 'trapped_chest' ? 'chest' : name
  return {
    geometry: oriented(vanillaGeometries().chest!, [0, SOUTH_YAW[horizontalFacing(block)]!, 0]),
    materials: {
      front: material(front),
      side: material(copper ? `${name}_inventory_side` : `${base}_side`),
      top: material(copper ? `${name}_inventory_top` : `${base}_top`)
    }
  }
}

function bed(block: StudioBlock): BlockModelDefinition {
  const head = flag(block, 'head_piece_bit')
  const half = head ? 'head' : 'feet'
  const cardinal = state(block, 'cardinal_direction')
  const yaw =
    typeof cardinal === 'string' && cardinal in SOUTH_YAW
      ? SOUTH_YAW[cardinal]!
      : integer(block, 'direction', 0, 3) * 90
  return {
    geometry: oriented(vanillaGeometries()[`bed_${half}`]!, [0, yaw, 0]),
    materials: {
      top: material(`bed_${half}_top`),
      side: material(`bed_${half}_side`),
      end: material(`bed_${half}_end`),
      wood: material('planks_oak')
    }
  }
}

function cake(block: StudioBlock, name: string): BlockModelDefinition {
  const hasCandle = name !== 'cake'
  const model = hasCandle ? 'candle_cake' : `cake_${integer(block, 'bite_counter', 0, 6)}`
  const materials: Record<string, BlockModelMaterial> = {
    bottom: material('cake_bottom'),
    top: material('cake_top'),
    side: material('cake_side'),
    inside: material('cake_inner')
  }
  if (hasCandle)
    materials.candle = material(`candles/${name.slice(0, -5)}${flag(block, 'lit') ? '_lit' : ''}`)
  return { geometry: vanillaGeometries()[model]!, materials }
}

function torch(block: StudioBlock, name: string): BlockModelDefinition {
  const texture =
    name === 'torch'
      ? 'torch_on'
      : name === 'redstone_torch'
        ? 'redstone_torch_on'
        : name === 'unlit_redstone_torch'
          ? 'redstone_torch_off'
          : name
  const facing = state(block, 'torch_facing_direction')
  // The state names identify the supporting wall, opposite the torch's tilt.
  const wallYaw: Record<string, number> = { west: 0, north: 90, east: 180, south: 270 }
  return typeof facing === 'string' && facing in wallYaw
    ? single('wall_torch', texture, 'torch', [0, wallYaw[facing]!, 0], true)
    : single('torch', texture, 'torch', [0, 0, 0], true)
}

/** Orient an upward model around the center of the voxel. */
function facingRotation(value: unknown, endRod = false): Vec3 {
  const facing =
    typeof value === 'string'
      ? value
      : ((endRod
          ? ['down', 'up', 'south', 'north', 'east', 'west']
          : ['down', 'up', 'north', 'south', 'west', 'east']
        )[Number(value)] ?? 'up')
  switch (facing) {
    case 'down':
      return [180, 0, 0]
    case 'north':
      return [90, 0, 0]
    case 'south':
      return [-90, 0, 0]
    case 'west':
      return [0, 0, 90]
    case 'east':
      return [0, 0, -90]
    default:
      return [0, 0, 0]
  }
}

/** Vanilla geometry only; custom namespaces are resolved from pack definitions. */
function resolvePlacedVanillaBlockModel(
  block: StudioBlock,
  library: WorldBlockLibrary | null = null,
  inventory = false
): BlockModelDefinition | null {
  if (block.name.includes(':') && !block.name.startsWith('minecraft:')) return null
  const name = block.name.replace(/^minecraft:/, '').replace(/^waxed_/, '')
  if (LANTERN.test(name))
    return single(
      flag(block, 'hanging') ? 'hanging_lantern' : 'lantern',
      name,
      'lantern',
      [0, 0, 0],
      true
    )
  if (CANDLE.test(name)) {
    if (name.endsWith('_cake')) return cake(block, name)
    return single(
      `candle_${integer(block, 'candles', 0, 3) + 1}`,
      `candles/${name}${flag(block, 'lit') ? '_lit' : ''}`,
      'all'
    )
  }
  if (name === 'cake') return cake(block, name)
  if (DOOR.test(name)) return door(block, name)
  if (TRAPDOOR.test(name)) return trapdoor(block, name)
  if (
    ['torch', 'redstone_torch', 'unlit_redstone_torch', 'soul_torch', 'copper_torch'].includes(name)
  )
    return torch(block, name)
  if (CHAIN.test(name)) {
    const axis = state(block, 'pillar_axis')
    const texture = name === 'iron_chain' ? 'chain' : name
    return {
      geometry: oriented(
        vanillaGeometries().chain!,
        axis === 'x' ? [0, 0, -90] : axis === 'z' ? [-90, 0, 0] : [0, 0, 0]
      ),
      materials: { chain1: material(`${texture}1`), chain2: material(`${texture}2`) }
    }
  }
  if (name === 'end_rod')
    return single(
      'end_rod',
      name,
      'end_rod',
      facingRotation(state(block, 'facing_direction'), true)
    )
  if (name === 'lightning_rod')
    return single(
      'lightning_rod',
      `lightning_rod${flag(block, 'powered_bit') ? '_powered' : ''}`,
      'texture',
      facingRotation(state(block, 'facing_direction'))
    )
  if (name.endsWith('_button')) {
    const texture = buttonTexture(name)
    if (texture)
      return single(
        flag(block, 'button_pressed_bit') ? 'button_pressed' : 'button',
        texture,
        'texture',
        facingRotation(state(block, 'facing_direction'))
      )
  }
  if (
    ['chest', 'trapped_chest', 'ender_chest'].includes(name) ||
    new RegExp(`^${COPPER}_chest$`).test(name)
  )
    return chest(block, name)
  // Bedrock stores a bed's dye in its block entity, outside the block palette.
  // The bundled canonical bed tiles supply the geometry's default red appearance.
  if (name === 'bed' || name === 'red_bed') return bed(block)
  if (name === 'ladder') {
    const yaw: Record<string, number> = { north: 0, east: 90, south: 180, west: 270 }
    return single('ladder', name, 'texture', [0, yaw[horizontalFacing(block)]!, 0])
  }
  if (name.endsWith('_pressure_plate')) {
    const texture =
      name === 'light_weighted_pressure_plate'
        ? 'gold_block'
        : name === 'heavy_weighted_pressure_plate'
          ? 'iron_block'
          : buttonTexture(name.replace(/_pressure_plate$/, '_button'))
    if (texture)
      return single(
        Number(state(block, 'redstone_signal')) > 0 ? 'pressure_plate_pressed' : 'pressure_plate',
        texture,
        'texture'
      )
  }
  if (name === 'flower_pot')
    return {
      geometry: vanillaGeometries().flower_pot!,
      materials: { flowerpot: material('flower_pot'), dirt: material('dirt') }
    }
  return resolveVanillaSpecialModel(block, library, inventory)
}

/** Inventory items for multiblock models include both stored palette halves. */
export function resolveVanillaBlockModel(
  block: StudioBlock,
  library: WorldBlockLibrary | null = null,
  inventory = false
): BlockModelDefinition | null {
  if (!vanillaModelCatalogLoaded()) return null
  if (!inventory) return resolvePlacedVanillaBlockModel(block, library)
  const name = block.name.replace(/^minecraft:/, '').replace(/^waxed_/, '')
  if (block.name.includes(':') && !block.name.startsWith('minecraft:')) return null
  if (DOOR.test(name))
    return combineBlockModelParts([
      { model: door({ ...block, states: {} }, name) },
      { model: door({ ...block, states: { upper_block_bit: true } }, name), offset: [0, 16, 0] }
    ])
  if (name === 'bed' || name === 'red_bed')
    return combineBlockModelParts([
      { model: bed({ ...block, states: {} }) },
      { model: bed({ ...block, states: { head_piece_bit: true } }), offset: [0, 0, -16] }
    ])
  if (
    [
      'small_dripleaf_block',
      'small_dripleaf',
      'sunflower',
      'lilac',
      'rose_bush',
      'peony',
      'tall_grass',
      'large_fern',
      'double_plant',
      'pitcher_plant'
    ].includes(name) ||
    (name === 'pitcher_crop' && Number(state(block, 'growth')) >= 3)
  ) {
    const states = { ...block.states, cardinal_direction: 'south' }
    const bottom = resolveVanillaSpecialModel({
      ...block,
      states: { ...states, upper_block_bit: false }
    })!
    const top = resolveVanillaSpecialModel({
      ...block,
      states: { ...states, upper_block_bit: true }
    })!
    return combineBlockModelParts([{ model: bottom }, { model: top, offset: [0, 16, 0] }])
  }
  if (name === 'skull' || name.endsWith('_head') || name.endsWith('_skull'))
    return resolveVanillaSpecialModel({ ...block, states: { facing_direction: 3 } }, library, true)
  if (['rail', 'golden_rail', 'detector_rail', 'activator_rail'].includes(name))
    return resolveVanillaSpecialModel(
      { ...block, states: { ...block.states, rail_direction: 0 } },
      library,
      true
    )
  if (
    name.endsWith('_shelf') ||
    name.endsWith('copper_golem_statue') ||
    name === 'dried_ghast' ||
    name === 'lectern'
  )
    return resolveVanillaSpecialModel(
      { ...block, states: { ...block.states, cardinal_direction: 'south' } },
      library,
      true
    )
  return resolvePlacedVanillaBlockModel(block, library, true)
}
