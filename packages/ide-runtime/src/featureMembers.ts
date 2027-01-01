import type { FeatureGroup, FeatureGroupMember } from '@salplabs/protocol'
import { uniqueKey, escapeRegExp } from '@salplabs/json-source'
import { isProjectPathEqualOrUnder, joinProjectPath, normalizeProjectPath } from './paths'

/** Where a copied feature's files come from: vanilla packs or the project. */
export type FeatureCopySource = {
  label: 'vanilla' | 'project'
  readBytes(path: string): Promise<Uint8Array>
  /** Project path a member is copied to before renaming; null skips it. */
  target(path: string): string | null
  /** The path inside its pack, as pack files reference it. */
  relative(path: string): string
}

/** Whether a copy gets its own version of a linked file or keeps referencing the base's. */
export type FeatureFileChoice = 'copy' | 'share'

/**
 * What a copy does with a member of the base's group:
 * - `copied`: written under the copy's names (owned members always are);
 * - `linked`: referenced as it is, never written;
 * - `shared`: a shared file (`blocks.json`, a texture atlas, …) the copy
 *   adds its records to instead of copying it.
 */
export type FeatureMemberRole = 'copied' | 'linked' | 'shared'

export type FeatureMemberClass = {
  path: string
  kind: string
  role: FeatureMemberRole
  /** Takes the copy's identifier: the definition and members the rule owns. */
  owned: boolean
  /** A linked file the copy may take its own version of (`files` choices). */
  choosable: boolean
  member: FeatureGroupMember
}

export type FeatureMemberChoices = {
  /** Per linked file, by its path in the group. */
  files?: Readonly<Record<string, FeatureFileChoice>>
  /** The choice for linked files `files` does not name. Defaults to sharing. */
  copyLinkedFiles?: boolean
}

/** The project's own files; copies stay beside their originals. */
export function projectFeatureSource(
  roots: { behaviorPack?: string; resourcePack?: string },
  readBytes: (path: string) => Promise<Uint8Array>
): FeatureCopySource {
  const packs = [roots.behaviorPack, roots.resourcePack]
    .filter((root): root is string => root !== undefined)
    .map(normalizeProjectPath)
  const root = (path: string) => packs.find(pack => isProjectPathEqualOrUnder(path, pack))
  return {
    label: 'project',
    readBytes,
    target: path => (path.split('/').includes('..') || root(path) === undefined ? null : path),
    relative: path => {
      const pack = root(path)
      return pack ? path.slice(pack.length + 1) : path
    }
  }
}

/** Numbered suffixes after the first: `_2`, `_3`, … */
export const numbered = (attempt: number) => `_${attempt + 1}`

/** Replace `name` where it stands as a whole word, or return null. */
export function swapName(text: string, name: string, next: string): string | null {
  const match = new RegExp(`(^|[^a-z0-9])${escapeRegExp(name)}(?=$|[^a-z0-9])`, 'i').exec(text)
  if (!match) return null
  const start = match.index + match[1]!.length
  return `${text.slice(0, start)}${next}${text.slice(start + name.length)}`
}

/**
 * How a copy of `group` rooted at `base` treats each member; `copyFeature`
 * writes exactly the `copied` members and merges records into `shared` ones,
 * so counts shown before copying match what is written. Members appear once,
 * the base first. Throws when the base cannot be copied.
 */
export function classifyFeatureMembers(
  group: FeatureGroup,
  source: Pick<FeatureCopySource, 'label' | 'target'>,
  base: string,
  choices: FeatureMemberChoices = {}
): { baseIdentifier: string; members: FeatureMemberClass[] } {
  const rule = group.duplicate
  const unique = [...new Map(group.members.map(member => [member.path, member])).values()]
  const seed = unique.find(member => member.path === base)
  if (!rule || !seed || !rule.owns.includes(seed.kind) || !source.target(base))
    throw new Error(`${base} is not a ${source.label} feature that can be duplicated.`)
  const baseIdentifier = group.seedIdentifier || seed.identifiers[0]
  if (!baseIdentifier) throw new Error(`Could not read the identifier of ${base}.`)
  // The language service marks owned members by the rule (a recipe is owned
  // when it produces the feature); without the mark, an owned kind is owned
  // when it shares the feature's identifier.
  const owns = (member: FeatureGroupMember) =>
    member.owned ??
    (rule.owns.includes(member.kind) &&
      (member.path === base || member.identifiers.includes(baseIdentifier)))
  const members = [seed, ...unique.filter(member => member !== seed)].map(
    (member): FeatureMemberClass => {
      const entry = { path: member.path, kind: member.kind, member }
      if (member.records !== undefined)
        return { ...entry, role: 'shared', owned: false, choosable: false }
      const copyable = !!source.target(member.path) && !rule.skip.includes(member.kind)
      if (rule.owns.includes(member.kind)) {
        const owned = copyable && (member === seed || owns(member))
        return { ...entry, role: owned ? 'copied' : 'linked', owned, choosable: false }
      }
      const choice = choices.files?.[member.path] ?? (choices.copyLinkedFiles ? 'copy' : 'share')
      return {
        ...entry,
        role: copyable && choice === 'copy' ? 'copied' : 'linked',
        owned: false,
        choosable: copyable
      }
    }
  )
  return { baseIdentifier, members }
}

/**
 * Where each `copied` member of a classification is written: its project
 * path with the base's short name swapped for `id` in the file name (or
 * `id_` prefixed), numbered when two copies would meet. By member path.
 */
export function featureCopyTargets(
  members: readonly FeatureMemberClass[],
  source: Pick<FeatureCopySource, 'target'>,
  baseIdentifier: string,
  id: string
): Map<string, string> {
  const shortName = baseIdentifier.slice(baseIdentifier.indexOf(':') + 1)
  const targets = new Map<string, string>()
  const allocated = new Set<string>()
  for (const { member, role } of members) {
    const target = role === 'copied' ? source.target(member.path) : null
    if (!target) continue
    const directory = target.slice(0, target.lastIndexOf('/') + 1)
    const file = member.path.slice(member.path.lastIndexOf('/') + 1)
    const extension = /\.[^./]+$/.exec(file)?.[0] ?? ''
    const base = file.slice(0, file.length - extension.length)
    const name = swapName(base, shortName, id) ?? `${id}_${base}`
    const candidate = joinProjectPath(directory, `${name}${extension}`)
    const stem = candidate.slice(0, candidate.length - extension.length)
    const path = `${uniqueKey(stem, name => allocated.has(`${name}${extension}`), numbered)}${extension}`
    allocated.add(path)
    targets.set(member.path, path)
  }
  return targets
}
