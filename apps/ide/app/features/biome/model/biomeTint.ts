import { builtInVanillaBiomeTints } from './vanillaBiomePalette'
import { normalizeDocumentPath } from './pathUtils'

export type BiomeTintCategory = 'grass' | 'foliage' | 'dry_foliage' | 'water'

export type BiomeTintColor = {
  r: number
  g: number
  b: number
}

export type BiomeTintLayerSelection = {
  normal: boolean
  colorable: boolean
}

export const DEFAULT_BIOME_TINT_LAYER_SELECTION: BiomeTintLayerSelection = {
  normal: false,
  colorable: true
}

export function normalizeBiomeTintLayerSelection(value: unknown): BiomeTintLayerSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_BIOME_TINT_LAYER_SELECTION }
  }
  const record = value as Record<string, unknown>
  return {
    normal: record.normal === true,
    colorable: record.colorable === true
  }
}

export type BiomeTint = {
  id: string
  biomeId: string
  category: BiomeTintCategory
  color: BiomeTintColor
  colorHex: string
  sourcePath: string
  sourceKind: 'client_biome' | 'biomes_client' | 'vanilla'
  sourceValue: string
  approximate: boolean
  colorMap?: string
}

export type BiomeTintContext = {
  listFiles?: () => Promise<string[]> | string[]
  readText?: (path: string) => Promise<string>
  parseJsonc?: (source: string) => unknown | Promise<unknown>
  /** Stable owner identity for sharing the catalog cache across calls. */
  cacheKey?: object
  /** Monotonic project/index revision used to invalidate cached documents. */
  revision?: { readonly value: number }
}

export type BiomeTintCatalog = {
  tints: BiomeTint[]
  files: string[]
  error?: string
}

export const BIOME_TINT_MAP_FALLBACKS: Record<string, BiomeTintColor> = {
  grass: { r: 121, g: 192, b: 90 },
  swamp_grass: { r: 110, g: 134, b: 74 },
  foliage: { r: 89, g: 173, b: 74 },
  birch: { r: 128, g: 167, b: 85 },
  dry_foliage: { r: 191, g: 173, b: 93 },
  evergreen: { r: 80, g: 125, b: 64 },
  mangrove_swamp_foliage: { r: 72, g: 139, b: 83 },
  swamp_foliage: { r: 75, g: 120, b: 69 }
}

type BiomeTintCatalogCacheEntry = {
  revision: number
  /** Whether this entry was allowed to discover project biome files. */
  includesProjectFiles: boolean
  value: Promise<BiomeTintCatalog>
}

const catalogCache = new WeakMap<object, BiomeTintCatalogCacheEntry>()

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

export function parseBiomeTintColor(value: unknown): BiomeTintColor | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return {
      r: (value >> 16) & 0xff,
      g: (value >> 8) & 0xff,
      b: value & 0xff
    }
  }
  if (Array.isArray(value) && value.length >= 3) {
    const channels = value.slice(0, 3).map(Number)
    if (channels.every(Number.isFinite)) {
      return {
        r: clampChannel(channels[0]!),
        g: clampChannel(channels[1]!),
        b: clampChannel(channels[2]!)
      }
    }
  }
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/^#/, '')
  if (!/^(?:[\da-f]{3}|[\da-f]{6})$/i.test(normalized)) return null
  const expanded =
    normalized.length === 3
      ? normalized
          .split('')
          .map(channel => `${channel}${channel}`)
          .join('')
      : normalized
  return {
    r: Number.parseInt(expanded.slice(0, 2), 16),
    g: Number.parseInt(expanded.slice(2, 4), 16),
    b: Number.parseInt(expanded.slice(4, 6), 16)
  }
}

function biomeTintColorHex(color: BiomeTintColor): string {
  return `#${[color.r, color.g, color.b].map(channel => clampChannel(channel).toString(16).padStart(2, '0')).join('')}`
}

function colorValue(
  value: unknown
): { color: BiomeTintColor; sourceValue: string; approximate: boolean; colorMap?: string } | null {
  const direct = parseBiomeTintColor(value)
  if (direct) return { color: direct, sourceValue: biomeTintColorHex(direct), approximate: false }
  const object = record(value)
  const map = typeof object?.color_map === 'string' ? object.color_map : null
  if (!map) return null
  const color = BIOME_TINT_MAP_FALLBACKS[map] ?? BIOME_TINT_MAP_FALLBACKS.grass!
  return {
    color,
    sourceValue: `color_map:${map}`,
    approximate: true,
    colorMap: map
  }
}

function categoryLabel(category: BiomeTintCategory): string {
  return category.replace('_', ' ')
}

function addTint(
  tints: BiomeTint[],
  input: {
    biomeId: string
    category: BiomeTintCategory
    value: unknown
    sourcePath: string
    sourceKind: BiomeTint['sourceKind']
  }
) {
  const parsed = colorValue(input.value)
  if (!parsed) return
  const colorHex = biomeTintColorHex(parsed.color)
  tints.push({
    id: `${input.sourcePath}:${input.biomeId}:${input.category}`,
    biomeId: input.biomeId,
    category: input.category,
    color: parsed.color,
    colorHex,
    sourcePath: input.sourcePath,
    sourceKind: input.sourceKind,
    sourceValue: parsed.sourceValue,
    approximate: parsed.approximate,
    colorMap: parsed.colorMap
  })
}

export function parseBiomeTintDocument(source: unknown, sourcePath: string): BiomeTint[] {
  const root = record(source)
  if (!root) return []
  const tints: BiomeTint[] = []
  const modern = record(root['minecraft:client_biome'])
  if (modern) {
    const identifier = record(modern.description)?.identifier
    const biomeId = typeof identifier === 'string' ? identifier : sourcePath
    const components = record(modern.components) ?? {}
    const grass = record(components['minecraft:grass_appearance'])
    const foliage = record(components['minecraft:foliage_appearance'])
    const dryFoliage = record(components['minecraft:dry_foliage_color'])
    const water = record(components['minecraft:water_appearance'])
    addTint(tints, {
      biomeId,
      category: 'grass',
      value: grass?.color,
      sourcePath,
      sourceKind: 'client_biome'
    })
    addTint(tints, {
      biomeId,
      category: 'foliage',
      value: foliage?.color,
      sourcePath,
      sourceKind: 'client_biome'
    })
    addTint(tints, {
      biomeId,
      category: 'dry_foliage',
      value: dryFoliage?.color,
      sourcePath,
      sourceKind: 'client_biome'
    })
    addTint(tints, {
      biomeId,
      category: 'water',
      value: water?.surface_color,
      sourcePath,
      sourceKind: 'client_biome'
    })
    return tints
  }

  const legacyBiomes = record(root.biomes)
  if (!legacyBiomes) return []
  for (const [biomeId, rawBiome] of Object.entries(legacyBiomes)) {
    const biome = record(rawBiome)
    if (!biome) continue
    addTint(tints, {
      biomeId,
      category: 'water',
      value: biome.water_surface_color,
      sourcePath,
      sourceKind: 'biomes_client'
    })
  }
  return tints
}

export async function loadBiomeTintCatalog(context: BiomeTintContext): Promise<BiomeTintCatalog> {
  if (!context.cacheKey || !context.revision) return await loadBiomeTintCatalogUncached(context)
  const cacheKey = context.cacheKey ?? context
  const revision = context.revision?.value ?? 0
  const includesProjectFiles = Boolean(context.listFiles)
  const cached = catalogCache.get(cacheKey)
  if (cached?.revision === revision && (!includesProjectFiles || cached.includesProjectFiles)) {
    return await cached.value
  }

  const value = loadBiomeTintCatalogUncached(context)
  catalogCache.set(cacheKey, { revision, includesProjectFiles, value })
  try {
    return await value
  } catch (cause) {
    const current = catalogCache.get(cacheKey)
    if (current?.value === value) catalogCache.delete(cacheKey)
    throw cause
  }
}

async function loadBiomeTintCatalogUncached(context: BiomeTintContext): Promise<BiomeTintCatalog> {
  let listed: string[] = []
  let error: string | undefined
  if (context.listFiles) {
    try {
      listed = await context.listFiles()
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
  }
  const files = (listed ?? []).filter(
    path =>
      /(?:^|\/)biomes_client\.json$/i.test(path) || /(?:^|\/)biomes\/[^/]+\.jsonc?$/i.test(path)
  )
  const tints: BiomeTint[] = []
  if (!context.readText) {
    const merged = new Map<string, BiomeTint>()
    for (const tint of builtInVanillaBiomeTints()) {
      merged.set(`${normalizeBiomeId(tint.biomeId)}:${tint.category}`, tint)
    }
    return { tints: [...merged.values()], files, ...(error ? { error } : {}) }
  }
  const readText = context.readText
  // Read and parse files concurrently; apply results and the first error in file order.
  const outcomes = await Promise.all(
    files.map(async (path): Promise<{ tints: BiomeTint[] } | { error: string }> => {
      try {
        const source = await readText(path)
        const parsed = context.parseJsonc ? await context.parseJsonc(source) : JSON.parse(source)
        return { tints: parseBiomeTintDocument(parsed, path) }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    })
  )
  for (const outcome of outcomes) {
    if ('tints' in outcome) tints.push(...outcome.tints)
    else error ??= outcome.error
  }
  const merged = new Map<string, BiomeTint>()
  for (const tint of builtInVanillaBiomeTints()) {
    merged.set(`${normalizeBiomeId(tint.biomeId)}:${tint.category}`, tint)
  }
  for (const tint of tints) {
    merged.set(`${normalizeBiomeId(tint.biomeId)}:${tint.category}`, tint)
  }
  return { tints: [...merged.values()], files, ...(error ? { error } : {}) }
}

function normalizeBiomeId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '')
}

/** Whether a TGA is an albedo/color layer suitable for biome tint simulation. */
export function isBiomeTintAlbedoPath(path: string): boolean {
  const filename = normalizeDocumentPath(path).split('/').pop() ?? ''
  const stem = filename.replace(/\.[^.]+$/, '')
  return !/(?:^|_)(?:normal|heightmap|mer|mers|metalness_emissive_roughness|metalness_emissive_roughness_subsurface)$/i.test(
    stem
  )
}

export function tintCategoryLabel(category: BiomeTintCategory): string {
  return categoryLabel(category)
}
