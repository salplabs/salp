import type { BiomeTint, BiomeTintCategory, BiomeTintColor } from './biomeTint'

/** Increment when the bundled approximation table changes. */
const VANILLA_BIOME_PALETTE_VERSION = 1
const VANILLA_BIOME_SOURCE_PATH = `builtin://minecraft/biomes/v${VANILLA_BIOME_PALETTE_VERSION}`

export const BIOME_TINT_MAP_FALLBACKS: Record<string, BiomeTintColor> = {
  grass: { r: 121, g: 192, b: 90 },
  swamp_grass: { r: 110, g: 134, b: 74 },
  foliage: { r: 89, g: 173, b: 74 },
  birch: { r: 128, g: 167, b: 85 },
  dry_foliage: { r: 191, g: 173, b: 93 },
  evergreen: { r: 80, g: 125, b: 64 },
  swamp_foliage: { r: 75, g: 120, b: 69 },
  mangrove_swamp_foliage: { r: 72, g: 139, b: 83 }
}

type VanillaBiomeFamily = {
  ids: string[]
  grass?: string
  foliage?: string
  dryFoliage?: string
  water?: string
}

// The game ships colormap textures rather than one direct RGB value for most
// grass and foliage appearances. These representative values intentionally
// remain approximate until a project supplies its own client-biome data.
const FAMILIES: VanillaBiomeFamily[] = [
  {
    ids: [
      'minecraft:plains',
      'minecraft:sunflower_plains',
      'minecraft:flower_forest',
      'minecraft:meadow'
    ],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#44AFF5'
  },
  {
    ids: [
      'minecraft:forest',
      'minecraft:forest_hills',
      'minecraft:roofed_forest',
      'minecraft:roofed_forest_mutated',
      'minecraft:dark_forest',
      'minecraft:dark_forest_hills',
      'minecraft:wooded_badlands'
    ],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#1E97F2'
  },
  {
    ids: [
      'minecraft:birch_forest',
      'minecraft:birch_forest_hills',
      'minecraft:birch_forest_mutated',
      'minecraft:birch_forest_hills_mutated'
    ],
    grass: 'grass',
    foliage: 'birch',
    dryFoliage: 'dry_foliage',
    water: '#44AFF5'
  },
  {
    ids: [
      'minecraft:taiga',
      'minecraft:taiga_hills',
      'minecraft:taiga_mutated',
      'minecraft:cold_taiga',
      'minecraft:cold_taiga_hills',
      'minecraft:cold_taiga_mutated',
      'minecraft:mega_taiga',
      'minecraft:mega_taiga_hills',
      'minecraft:redwood_taiga_mutated',
      'minecraft:redwood_taiga_hills_mutated',
      'minecraft:old_growth_pine_taiga',
      'minecraft:old_growth_spruce_taiga'
    ],
    grass: 'grass',
    foliage: 'evergreen',
    dryFoliage: 'dry_foliage',
    water: '#287082'
  },
  {
    ids: [
      'minecraft:snowy_plains',
      'minecraft:ice_spikes',
      'minecraft:snowy_taiga',
      'minecraft:snowy_taiga_hills',
      'minecraft:snowy_taiga_mutated',
      'minecraft:grove',
      'minecraft:snowy_slopes',
      'minecraft:frozen_peaks',
      'minecraft:jagged_peaks'
    ],
    grass: 'grass',
    foliage: 'evergreen',
    dryFoliage: 'dry_foliage',
    water: '#2570B5'
  },
  {
    ids: ['minecraft:swampland', 'minecraft:swampland_mutated', 'minecraft:mangrove_swamp'],
    grass: 'swamp_grass',
    foliage: 'swamp_foliage',
    dryFoliage: 'dry_foliage',
    water: '#3F76E4'
  },
  {
    ids: [
      'minecraft:jungle',
      'minecraft:jungle_edge',
      'minecraft:jungle_edge_mutated',
      'minecraft:jungle_hills',
      'minecraft:jungle_mutated',
      'minecraft:bamboo_jungle',
      'minecraft:bamboo_jungle_hills'
    ],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#1E97F2'
  },
  {
    ids: [
      'minecraft:cherry_grove',
      'minecraft:meadow',
      'minecraft:windswept_forest',
      'minecraft:windswept_hills',
      'minecraft:windswept_gravelly_hills',
      'minecraft:windswept_savanna'
    ],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#44AFF5'
  },
  {
    ids: [
      'minecraft:savanna',
      'minecraft:savanna_mutated',
      'minecraft:savanna_plateau',
      'minecraft:savanna_plateau_mutated'
    ],
    grass: 'grass',
    foliage: 'dry_foliage',
    dryFoliage: 'dry_foliage',
    water: '#32A598'
  },
  {
    ids: [
      'minecraft:desert',
      'minecraft:desert_hills',
      'minecraft:desert_mutated',
      'minecraft:badlands',
      'minecraft:badlands_plateau',
      'minecraft:badlands_plateau_mutated',
      'minecraft:eroded_badlands'
    ],
    grass: 'dry_foliage',
    foliage: 'dry_foliage',
    dryFoliage: 'dry_foliage',
    water: '#32A598'
  },
  {
    ids: ['minecraft:ocean', 'minecraft:deep_ocean'],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#1787D4'
  },
  {
    ids: ['minecraft:warm_ocean', 'minecraft:deep_warm_ocean'],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#02B0E5'
  },
  {
    ids: ['minecraft:lukewarm_ocean', 'minecraft:deep_lukewarm_ocean'],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#0D96DB'
  },
  {
    ids: ['minecraft:cold_ocean', 'minecraft:deep_cold_ocean'],
    grass: 'grass',
    foliage: 'evergreen',
    dryFoliage: 'dry_foliage',
    water: '#2080C9'
  },
  {
    ids: ['minecraft:frozen_ocean', 'minecraft:deep_frozen_ocean', 'minecraft:legacy_frozen_ocean'],
    grass: 'grass',
    foliage: 'evergreen',
    dryFoliage: 'dry_foliage',
    water: '#2570B5'
  },
  {
    ids: [
      'minecraft:river',
      'minecraft:frozen_river',
      'minecraft:beach',
      'minecraft:cold_beach',
      'minecraft:stone_beach'
    ],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#44AFF5'
  },
  {
    ids: [
      'minecraft:stony_shore',
      'minecraft:stony_peaks',
      'minecraft:mushroom_fields',
      'minecraft:mushroom_field_shore'
    ],
    grass: 'grass',
    foliage: 'foliage',
    dryFoliage: 'dry_foliage',
    water: '#44AFF5'
  },
  {
    ids: [
      'minecraft:the_end',
      'minecraft:end_highlands',
      'minecraft:end_midlands',
      'minecraft:small_end_islands',
      'minecraft:end_barrens',
      'minecraft:deep_dark',
      'minecraft:dripstone_caves',
      'minecraft:lush_caves'
    ],
    water: '#62529E'
  },
  {
    ids: [
      'minecraft:hell',
      'minecraft:nether_wastes',
      'minecraft:basalt_deltas',
      'minecraft:crimson_forest',
      'minecraft:warped_forest',
      'minecraft:soulsand_valley'
    ],
    water: '#905957'
  }
]

export function biomeTintColorHex(color: BiomeTintColor): string {
  return `#${[color.r, color.g, color.b].map(channel => channel.toString(16).padStart(2, '0')).join('')}`
}

function parseHex(value: string): BiomeTintColor {
  const normalized = value.replace(/^#/, '')
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16)
  }
}

function addTint(tints: BiomeTint[], biomeId: string, category: BiomeTintCategory, value: string) {
  const isMap = !value.startsWith('#')
  const color = isMap
    ? (BIOME_TINT_MAP_FALLBACKS[value] ?? BIOME_TINT_MAP_FALLBACKS.grass!)
    : parseHex(value)
  const colorHex = biomeTintColorHex(color)
  tints.push({
    id: `${VANILLA_BIOME_SOURCE_PATH}:${biomeId}:${category}`,
    biomeId,
    category,
    color,
    colorHex,
    sourcePath: VANILLA_BIOME_SOURCE_PATH,
    sourceKind: 'vanilla',
    sourceValue: isMap ? `color_map:${value}` : colorHex,
    approximate: true,
    ...(isMap ? { colorMap: value } : {})
  })
}

export function builtInVanillaBiomeTints(): BiomeTint[] {
  const tints: BiomeTint[] = []
  for (const family of FAMILIES) {
    for (const biomeId of family.ids) {
      if (family.grass) addTint(tints, biomeId, 'grass', family.grass)
      if (family.foliage) addTint(tints, biomeId, 'foliage', family.foliage)
      if (family.dryFoliage) addTint(tints, biomeId, 'dry_foliage', family.dryFoliage)
      if (family.water) addTint(tints, biomeId, 'water', family.water)
    }
  }
  return tints
}
