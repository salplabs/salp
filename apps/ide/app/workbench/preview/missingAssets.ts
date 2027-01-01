import { createMemo, createSignal } from '@solidjs/signals'
import type { ModelAssetOwner } from '@salplabs/ide-runtime/protocol'
import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'

/** What a preview cannot draw or play for lack of a file: neither the project nor vanilla has it. */
export type MissingAsset = {
  kind: keyof typeof LABELS
  /** As the user wrote it, such as `geometry.pig` or `textures/entity/pig`. */
  name: string
  /** There is a file, but not one that can be read. */
  unreadable?: boolean
}

const LABELS = {
  block: ['block', 'blocks'],
  clientEntity: ['client entity', 'client entities'],
  geometry: ['geometry', 'geometries'],
  particle: ['particle', 'particles'],
  sound: ['sound', 'sounds'],
  texture: ['texture', 'textures']
} as const

/** Names told apart before the rest is only counted. */
const NAMED = 3

/** One line naming what is missing, by kind: "Missing textures: a, b and 12 more". */
export function missingAssetsText(missing: readonly MissingAsset[]): string {
  const groups = Map.groupBy(
    missing,
    ({ kind, unreadable }) => `${unreadable ? 'Unreadable' : 'Missing'} ${kind}`
  )
  return [...groups.values()]
    .map(group => {
      const { kind, unreadable } = group[0]!
      const names = group.map(asset => asset.name)
      const rest = names.length - NAMED + 1
      const list =
        names.length > NAMED
          ? `${names.slice(0, NAMED - 1).join(', ')} and ${rest} more`
          : names.join(', ')
      return `${unreadable ? 'Unreadable' : 'Missing'} ${LABELS[kind][names.length > 1 ? 1 : 0]}: ${list}`
    })
    .join(' · ')
}

/**
 * Whether vanilla may have it. Its names are `minecraft:pig`, or dotted or a
 * path without a namespace (`geometry.pig`, `textures/entity/pig`).
 */
export function vanillaMayHave({ name, unreadable }: MissingAsset): boolean {
  return !unreadable && (name.startsWith('minecraft:') || /^[^:]*[./][^:]*$/.test(name))
}

/** The texture at a pack path, named as files refer to it. */
export function missingTexture(path: string, unreadable = false): MissingAsset {
  const name = path.replace(/^.*?\/(?=textures\/)/, '').replace(/\.(?:png|tga|jpe?g|webp)$/i, '')
  return { kind: 'texture', name, ...(unreadable ? { unreadable } : {}) }
}

/**
 * The geometries an owner names and no file declares. The game itself has the
 * `minecraft:` ones (`minecraft:geometry.full_block`), and what vanilla's own
 * owners name in vain, such as the shape of a boat. Animations and render
 * controllers stay out: vanilla's name some that no pack has, and draw fine.
 */
export function missingGeometries(
  owner: Pick<ModelAssetOwner, 'path' | 'geometries'>
): MissingAsset[] {
  if (isVanillaResourcePath(owner.path)) return []
  return owner.geometries.flatMap(({ identifier, path }) =>
    path || identifier.startsWith('minecraft:') ? [] : [{ kind: 'geometry', name: identifier }]
  )
}

const isSame = (a: MissingAsset, b: MissingAsset | undefined) =>
  a.kind === b?.kind && a.name === b.name && a.unreadable === b.unreadable

/**
 * What one preview is missing. Each step that draws a part of it reports its
 * own list, which replaces the one it reported before.
 */
export function createMissingAssets() {
  const [parts, setParts] = createSignal<Readonly<Record<string, readonly MissingAsset[]>>>({})
  const list = createMemo(() => {
    const assets = new Map<string, MissingAsset>()
    for (const asset of Object.values(parts()).flat())
      assets.set(`${asset.kind} ${asset.name}`, asset)
    return [...assets.values()]
  })
  return {
    list,
    report(part: string, missing: readonly MissingAsset[]) {
      // Blocks report once for each face, so the same list often comes again.
      setParts(before => {
        const known = before[part] ?? []
        const isKnown =
          known.length === missing.length && missing.every((asset, i) => isSame(asset, known[i]))
        return isKnown ? before : { ...before, [part]: missing }
      })
    },
    clear() {
      setParts(before => (Object.keys(before).length ? {} : before))
    }
  }
}
