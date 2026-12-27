/**
 * Vanilla pack paths (`behavior_pack/…`, `resource_pack/…`) and the project
 * paths they map to, by the rules of `salp_bedrock::PackLayer`.
 */
import { resolvePackRoots } from '@salpland/ide-runtime/browser/shell'
import { parseVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'

/** Vanilla's packs: the canonical folder and path prefix of each, and the project pack root it maps to. */
const VANILLA_PACKS = [
  {
    canonical: 'behavior_pack',
    prefix: 'behavior_pack/',
    root: 'behaviorPack',
    label: 'behavior pack'
  },
  {
    canonical: 'resource_pack',
    prefix: 'resource_pack/',
    root: 'resourcePack',
    label: 'resource pack'
  }
] as const
type VanillaPack = (typeof VANILLA_PACKS)[number]
type VanillaPackRoot = VanillaPack['root']

/** Vanilla's pack of a project pack root. */
export function vanillaPackFor(root: VanillaPackRoot): VanillaPack {
  return VANILLA_PACKS.find(pack => pack.root === root)!
}

/**
 * The project folder a pack sits at: its configured root, else the pack
 * type's default folder (`salp_bedrock_data::default_pack_folder`), as the
 * index reads it. Without slashes; empty for the project root.
 */
export function packFolder(
  root: VanillaPackRoot,
  packRoots: Readonly<Record<string, string | undefined>>
): string {
  const configured = packRoots[root]
  return (configured ?? resolvePackRoots()[root] ?? '').replace(/^\/+|\/+$/g, '')
}

/**
 * A project pack path as vanilla's canonical path (`RP/x` → `resource_pack/x`),
 * by the rules of `salp_bedrock::PackLayer::canonical`: an unconfigured pack
 * sits at its default folder, and the longer root wins when one pack folder
 * holds the other. `__vanilla__/` paths name their canonical path.
 */
export function canonicalVanillaPath(
  path: string,
  packRoots: Readonly<Record<string, string | undefined>>
): string | null {
  const virtual = parseVanillaResourcePath(path)
  if (virtual) return virtual.path
  const packs = VANILLA_PACKS.map(pack => ({
    pack,
    folder: packFolder(pack.root, packRoots)
  })).sort((a, b) => b.folder.length - a.folder.length)
  for (const { pack, folder } of packs) {
    if (folder === '') return `${pack.prefix}${path}`
    if (path.startsWith(`${folder}/`)) return `${pack.prefix}${path.slice(folder.length + 1)}`
  }
  return null
}

/** True for canonical `behavior_pack/…` and `resource_pack/…` source paths. */
export function isVanillaSourcePath(path: string): boolean {
  return (
    VANILLA_PACKS.some(pack => path.startsWith(pack.prefix) && path.length > pack.prefix.length) &&
    !path.split('/').includes('..')
  )
}

/** The vanilla pack a source path is in, or null. */
function vanillaPackOf(source: string): VanillaPack | null {
  return VANILLA_PACKS.find(pack => source.startsWith(pack.prefix)) ?? null
}

/** A vanilla source path inside its pack, as pack files reference it: `entities/pig.json`. */
export function vanillaPackRelativePath(source: string): string {
  const pack = vanillaPackOf(source)
  return pack ? source.slice(pack.prefix.length) : source
}

/**
 * The project path a vanilla source path is copied to (the same path in the
 * project's pack of that type), or null when it is not a vanilla pack path
 * or the project lacks that pack. Unlike reads (`canonicalVanillaPath`),
 * copies never fall back to a default folder: an import must not write into
 * a pack the project does not configure. An empty root is the project root.
 */
export function vanillaProjectPath(
  source: string,
  packRoots: Readonly<Record<string, string | undefined>>
): string | null {
  const pack = vanillaPackOf(source)
  const root = pack ? packRoots[pack.root]?.replace(/\/+$/, '') : undefined
  if (!pack || root === undefined || !isVanillaSourcePath(source)) return null
  const relative = source.slice(pack.prefix.length)
  return root ? `${root}/${relative}` : relative
}

/** Why a vanilla source path has no project path in this project. */
export function vanillaProjectPathUnavailableReason(source: string): string {
  const pack = vanillaPackOf(source)
  return pack ? `This project has no ${pack.label}.` : 'Not a vanilla pack file.'
}

/**
 * A project path inside the pack that holds it: `BP/loot_tables/a.json` →
 * `loot_tables/a.json`. The deepest pack root wins, and an empty root (a pack
 * at the project root) only takes paths no other pack holds; null when no
 * pack holds it.
 */
export function projectPackRelativePath(
  path: string,
  packRoots: Readonly<Record<string, string | undefined>>
): string | null {
  const prefixes = Object.values(packRoots)
    .filter((root): root is string => root !== undefined)
    .map(root => {
      const trimmed = root.replace(/\/+$/, '')
      return trimmed ? `${trimmed}/` : ''
    })
    .sort((a, b) => b.length - a.length)
  const prefix = prefixes.find(entry => path.startsWith(entry) && path.length > entry.length)
  return prefix === undefined ? null : path.slice(prefix.length)
}
