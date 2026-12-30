import { Jsonc } from '@salpland/json-source'
import {
  JIGSAW_FORMAT_VERSION,
  poolPathFor,
  setJsoncPath,
  SET_ROOT,
  STRUCTURE_ROOT
} from './jigsawEdits'

type Anchor = 'absolute' | 'above_bottom' | 'below_top' | 'from_sea'
type StartHeight =
  | { type: 'constant'; value: Partial<Record<Anchor, number>> }
  | {
      type: 'uniform'
      value: { min: Partial<Record<Anchor, number>>; max: Partial<Record<Anchor, number>> }
    }

/** Settings that belong together, named after the place they put a structure in. */
export type LocationPreset = {
  id: string
  label: string
  description: string
  icon: string
  step: string
  terrainAdaptation?: string
  heightmap?: string
  startHeight: StartHeight
  biome: string
}

const at = (absolute: number): StartHeight => ({ type: 'constant', value: { absolute } })

export const LOCATION_PRESETS: readonly LocationPreset[] = [
  {
    id: 'surface',
    label: 'On the surface',
    description: 'Stands on the ground, like a village.',
    icon: 'house',
    step: 'surface_structures',
    terrainAdaptation: 'beard_thin',
    heightmap: 'world_surface',
    startHeight: at(0),
    biome: 'overworld'
  },
  {
    id: 'underground',
    label: 'Underground',
    description: 'Sealed in stone, like trial chambers.',
    icon: 'pickaxe',
    step: 'underground_structures',
    terrainAdaptation: 'encapsulate',
    startHeight: {
      type: 'uniform',
      value: { min: { absolute: -40 }, max: { absolute: -20 } }
    },
    biome: 'overworld'
  },
  {
    id: 'cavern',
    label: 'In a cavern',
    description: 'Clears its own space, like an ancient city.',
    icon: 'mountain',
    step: 'underground_decoration',
    terrainAdaptation: 'beard_box',
    startHeight: at(-27),
    biome: 'overworld'
  },
  {
    id: 'buried',
    label: 'Buried',
    description: 'Covered by the ground, like trail ruins.',
    icon: 'shovel',
    step: 'underground_structures',
    terrainAdaptation: 'bury',
    heightmap: 'world_surface',
    startHeight: at(-15),
    biome: 'overworld'
  },
  {
    id: 'ocean',
    label: 'On the ocean floor',
    description: 'Under water, like an ocean ruin.',
    icon: 'waves',
    step: 'surface_structures',
    heightmap: 'ocean_floor',
    startHeight: at(0),
    biome: 'ocean'
  },
  {
    id: 'sky',
    label: 'In the sky',
    description: 'Floats 60 blocks above the ground.',
    icon: 'cloud',
    step: 'surface_structures',
    heightmap: 'world_surface',
    startHeight: at(60),
    biome: 'overworld'
  }
]

/** How far apart a set's structures are, in chunks. */
export type RarityPreset = {
  id: string
  label: string
  spacing: number
  separation: number
}
export const RARITY_PRESETS: readonly RarityPreset[] = [
  { id: 'common', label: 'Common', spacing: 16, separation: 6 },
  { id: 'uncommon', label: 'Uncommon', spacing: 34, separation: 8 },
  { id: 'rare', label: 'Rare', spacing: 64, separation: 24 },
  { id: 'very-rare', label: 'Very rare', spacing: 128, separation: 48 }
]

/** What a spacing means to someone walking: the side of one cell in blocks. */
export function spacingSummary(spacing: number): string {
  const blocks = Math.max(1, spacing) * 16
  return `At most one in every ${blocks} × ${blocks} blocks`
}

/** Biome tags worth offering by name; any other tag can still be typed. */
export const BIOME_CHOICES: readonly { label: string; value: string }[] = [
  ['Overworld (every usual biome)', 'overworld'],
  ['Plains', 'plains'],
  ['Forest', 'forest'],
  ['Flower forest', 'flower_forest'],
  ['Birch forest', 'birch'],
  ['Dark forest', 'roofed'],
  ['Cherry grove', 'cherry_grove'],
  ['Pale garden', 'pale_garden'],
  ['Taiga', 'taiga'],
  ['Jungle', 'jungle'],
  ['Swamp', 'swamp'],
  ['Mangrove swamp', 'mangrove_swamp'],
  ['Savanna', 'savanna'],
  ['Desert', 'desert'],
  ['Badlands', 'mesa'],
  ['Mountains', 'mountains'],
  ['Frozen biomes', 'frozen'],
  ['Mushroom fields', 'mooshroom_island'],
  ['Beach', 'beach'],
  ['River', 'river'],
  ['Ocean', 'ocean'],
  ['Deep ocean', 'deep'],
  ['Lush caves', 'lush_caves'],
  ['Dripstone caves', 'dripstone_caves'],
  ['Deep dark', 'deep_dark'],
  ['Nether', 'nether'],
  ['The End', 'the_end']
].map(([label, value]) => ({ label: label!, value: value! }))

/** The fields a location preset decides, by their place in the definition. */
export function locationFields(preset: LocationPreset): [string, unknown][] {
  return [
    ['step', preset.step],
    ['terrain_adaptation', preset.terrainAdaptation],
    ['heightmap_projection', preset.heightmap],
    ['start_height', preset.startHeight]
  ]
}

/** The preset a definition follows; its exact height may differ, except up in the sky. */
export function matchLocation(definition: Record<string, unknown> | null): LocationPreset | null {
  if (!definition) return null
  const or = (value: unknown, fallback: string) => (value === undefined ? fallback : value)
  const height = (definition.start_height as { value?: { absolute?: unknown } } | undefined)?.value
    ?.absolute
  const high = typeof height === 'number' && height >= 30
  return (
    LOCATION_PRESETS.find(
      preset =>
        or(definition.step, 'surface_structures') === preset.step &&
        or(definition.terrain_adaptation, 'none') === (preset.terrainAdaptation ?? 'none') &&
        or(definition.heightmap_projection, 'none') === (preset.heightmap ?? 'none') &&
        (preset.id === 'sky') === (high && preset.heightmap === 'world_surface')
    ) ?? null
  )
}

export function matchRarity(spacing: number, separation: number): RarityPreset | null {
  return (
    RARITY_PRESETS.find(preset => preset.spacing === spacing && preset.separation === separation) ??
    null
  )
}

/** Write a definition's root into a file, keeping whatever else it holds. */
function define(source: string, root: string, fields: Record<string, unknown>): string {
  if (!source.trim() || /^\s*\{\s*\}\s*$/.test(source))
    return `${JSON.stringify({ format_version: JIGSAW_FORMAT_VERSION, [root]: fields }, null, 2)}\n`
  let next = setJsoncPath(new Jsonc(source), ['format_version'], JIGSAW_FORMAT_VERSION)
  for (const [key, value] of Object.entries(fields)) next = setJsoncPath(next, [root, key], value)
  return next.source
}

export function defineStructure(
  source: string,
  identifier: string,
  startPool: string,
  location: LocationPreset
): string {
  return define(source, STRUCTURE_ROOT, {
    description: { identifier },
    start_pool: startPool,
    max_depth: 6,
    max_distance_from_center: 80,
    ...Object.fromEntries(locationFields(location).filter(([, value]) => value !== undefined)),
    biome_filters: [{ test: 'has_biome_tag', value: location.biome }]
  })
}

export function defineStructureSet(
  source: string,
  identifier: string,
  structures: readonly string[],
  rarity: RarityPreset
): string {
  return define(source, SET_ROOT, {
    description: { identifier },
    placement: {
      type: 'minecraft:random_spread',
      salt: randomSalt(),
      spacing: rarity.spacing,
      separation: rarity.separation,
      spread_type: 'linear'
    },
    structures: structures.map(structure => ({ structure, weight: 1 }))
  })
}

export function randomSalt(): number {
  return Math.floor(Math.random() * 2_000_000_000)
}

/** Set file path for an identifier, as `poolPathFor` does for pools. */
export function setPathFor(behaviorPackRoot: string, identifier: string): string {
  return poolPathFor(behaviorPackRoot, identifier, 'structure_sets')
}

/** What a worldgen file is about, from its folder. */
export function worldgenKind(path: string): 'structure' | 'set' {
  return /(?:^|\/)worldgen\/structure_sets\//i.test(path) ? 'set' : 'structure'
}

/** `BP/worldgen/structures/ruins/tower.json` → `ruins/tower`, usable in an identifier. */
export function worldgenName(path: string): string {
  return identifierName(
    path.replace(/^.*?(?:^|\/)worldgen\/[^/]+\//i, '').replace(/(?:\.[a-z0-9]+)+$/i, '')
  )
}

/** Typed text as the part of an identifier after its namespace. */
export function identifierName(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_/.-]+/g, '_')
    .replace(/^[/_]+|[/_]+$/g, '')
}

/** What someone typed as a full identifier; a namespace they typed is kept. */
export function toIdentifier(text: string, namespace: string): string {
  const [name, given] = text.trim().toLowerCase().split(':').reverse()
  const short = identifierName(name ?? '')
  return short && `${given || namespace}:${short}`
}
