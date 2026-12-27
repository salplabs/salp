/** Bedrock concepts the agent's changes are grouped by, so the tray reads "Firefly" instead of five paths. */

type ConceptKind =
  | 'entity'
  | 'client_entity'
  | 'item'
  | 'block'
  | 'texture'
  | 'model'
  | 'animation'
  | 'animation_controller'
  | 'render_controller'
  | 'loot_table'
  | 'recipe'
  | 'spawn_rule'
  | 'lang'
  | 'manifest'
  | 'function'
  | 'script'
  | 'sound'
  | 'particle'
  | 'structure'
  | 'feature'
  | 'biome'
  | 'trading'
  | 'attachable'
  | 'config'
  | 'file'

type ConceptSide = 'behavior' | 'resource' | 'project'

type PathConcept = {
  kind: ConceptKind
  side: ConceptSide
  /** Shared feature name (`firefly`), or null for project-wide files such as lang and manifests. */
  name: string | null
}

const KIND_LABEL: Record<ConceptKind, string> = {
  entity: 'Entity',
  client_entity: 'Client entity',
  item: 'Item',
  block: 'Block',
  texture: 'Texture',
  model: 'Model',
  animation: 'Animation',
  animation_controller: 'Animation controller',
  render_controller: 'Render controller',
  loot_table: 'Loot table',
  recipe: 'Recipe',
  spawn_rule: 'Spawn rule',
  lang: 'Translations',
  manifest: 'Manifest',
  function: 'Function',
  script: 'Script',
  sound: 'Sounds',
  particle: 'Particle',
  structure: 'Structure',
  feature: 'World feature',
  biome: 'Biome',
  trading: 'Trades',
  attachable: 'Attachable',
  config: 'Project config',
  file: 'File'
}

/** Folder name → concept, checked from the deepest matching segment. Behavior and resource folders differ by plural. */
const FOLDERS: Record<string, { kind: ConceptKind; side: ConceptSide }> = {
  entities: { kind: 'entity', side: 'behavior' },
  entity: { kind: 'client_entity', side: 'resource' },
  items: { kind: 'item', side: 'behavior' },
  blocks: { kind: 'block', side: 'behavior' },
  textures: { kind: 'texture', side: 'resource' },
  models: { kind: 'model', side: 'resource' },
  animations: { kind: 'animation', side: 'resource' },
  animation_controllers: { kind: 'animation_controller', side: 'resource' },
  render_controllers: { kind: 'render_controller', side: 'resource' },
  loot_tables: { kind: 'loot_table', side: 'behavior' },
  recipes: { kind: 'recipe', side: 'behavior' },
  spawn_rules: { kind: 'spawn_rule', side: 'behavior' },
  texts: { kind: 'lang', side: 'project' },
  functions: { kind: 'function', side: 'behavior' },
  scripts: { kind: 'script', side: 'behavior' },
  sounds: { kind: 'sound', side: 'resource' },
  particles: { kind: 'particle', side: 'resource' },
  structures: { kind: 'structure', side: 'behavior' },
  features: { kind: 'feature', side: 'behavior' },
  feature_rules: { kind: 'feature', side: 'behavior' },
  biomes: { kind: 'biome', side: 'behavior' },
  trading: { kind: 'trading', side: 'behavior' },
  attachables: { kind: 'attachable', side: 'resource' }
}

const SUFFIXES =
  /\.(?:entity|geo|animation|animation_controller|render_controller|loot|recipe|spawn|attachable|particle|ac|rc|bp|rp)$/i

/** `BP/entities/mobs/firefly.json` → `firefly`. */
export function featureName(path: string): string {
  const base = path.split('/').pop() ?? path
  let stem = base.replace(/\.[^.]+$/, '')
  while (SUFFIXES.test(stem)) stem = stem.replace(SUFFIXES, '')
  return stem
}

function packSide(segments: readonly string[]): ConceptSide | null {
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (lower === 'bp' || lower.startsWith('behavior') || lower.endsWith('_bp')) return 'behavior'
    if (lower === 'rp' || lower.startsWith('resource') || lower.endsWith('_rp')) return 'resource'
  }
  return null
}

export function classifyPath(path: string): PathConcept {
  const segments = path.replace(/\\/g, '/').split('/').filter(Boolean)
  const base = (segments.at(-1) ?? '').toLowerCase()
  const side = packSide(segments)
  if (base === 'config.json' && segments.length === 1)
    return { kind: 'config', side: 'project', name: null }
  if (base === 'manifest.json') return { kind: 'manifest', side: side ?? 'project', name: null }
  if (base.endsWith('.lang') || base === 'languages.json')
    return { kind: 'lang', side: 'project', name: null }
  if (
    base === 'sound_definitions.json' ||
    base === 'sounds.json' ||
    base === 'item_texture.json' ||
    base === 'terrain_texture.json' ||
    base === 'blocks.json'
  ) {
    return { kind: base.includes('sound') ? 'sound' : 'texture', side: 'resource', name: null }
  }
  for (let index = segments.length - 2; index >= 0; index--) {
    const folder = FOLDERS[segments[index]!.toLowerCase()]
    if (!folder) continue
    // `textures/entity/firefly.png` is a texture, not a client entity.
    if (
      folder.kind === 'client_entity' &&
      index > 0 &&
      FOLDERS[segments[index - 1]!.toLowerCase()]?.kind === 'texture'
    )
      continue
    if (
      folder.kind === 'client_entity' &&
      index > 0 &&
      FOLDERS[segments[index - 1]!.toLowerCase()]?.kind === 'model'
    )
      continue
    const outer = segments
      .slice(0, index)
      .map(segment => FOLDERS[segment.toLowerCase()])
      .find(Boolean)
    const resolved = outer?.kind === 'texture' || outer?.kind === 'model' ? outer : folder
    return { kind: resolved.kind, side: side ?? resolved.side, name: featureName(path) }
  }
  if (/\.(?:png|tga|jpe?g)$/i.test(base))
    return { kind: 'texture', side: side ?? 'resource', name: featureName(path) }
  if (/\.mcfunction$/i.test(base))
    return { kind: 'function', side: side ?? 'behavior', name: featureName(path) }
  if (/\.[jt]s$/i.test(base))
    return { kind: 'script', side: side ?? 'behavior', name: featureName(path) }
  return { kind: 'file', side: side ?? 'project', name: null }
}

export function conceptLabel(kind: ConceptKind): string {
  return KIND_LABEL[kind]
}

/** `firefly_lantern` → `Firefly lantern`. */
function displayName(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').trim()
  return words ? words[0]!.toUpperCase() + words.slice(1) : name
}

export type ConceptGroup<T> = {
  key: string
  title: string
  /** Primary concept, e.g. `entity` when a behavior entity is part of the group. */
  kind: ConceptKind
  items: (T & { concept: PathConcept })[]
}

const PRIMARY_ORDER: ConceptKind[] = [
  'entity',
  'block',
  'item',
  'biome',
  'feature',
  'structure',
  'recipe',
  'loot_table',
  'client_entity',
  'attachable',
  'particle',
  'model',
  'texture'
]

/** Group paths that share a feature name; project-wide files collect under "Project". */
export function groupByConcept<T extends { path: string }>(items: readonly T[]): ConceptGroup<T>[] {
  const groups = new Map<string, ConceptGroup<T>>()
  for (const item of items) {
    const concept = classifyPath(item.path)
    const key = concept.name ?? '__project__'
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        title: concept.name ? displayName(concept.name) : 'Project',
        kind: concept.kind,
        items: []
      }
      groups.set(key, group)
    }
    group.items.push({ ...item, concept })
  }
  for (const group of groups.values()) {
    const kinds = group.items.map(item => item.concept.kind)
    group.kind = PRIMARY_ORDER.find(kind => kinds.includes(kind)) ?? kinds[0] ?? 'file'
  }
  return [...groups.values()].sort(
    (a, b) => (a.key === '__project__' ? 1 : 0) - (b.key === '__project__' ? 1 : 0)
  )
}
