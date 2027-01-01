import {
  resolveFeatureView,
  type FeatureViewPresentation,
  type FeatureViewResolver
} from '@salplabs/ide-runtime/browser/shell'
import type { FeatureGroup, FeatureGroupMember } from '@salplabs/ide-runtime/protocol'
import { baseName } from '~/workbench/explorer/fileTree'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** A feature with its files. How each file shows is only worked out for the one that is open. */
export class FeatureGroupView {
  readonly kind: string
  readonly categoryKey: string
  readonly label: string
  readonly seedPath: string | null

  constructor(
    readonly key: string,
    seed: FeatureGroupMember,
    group: FeatureGroup,
    readonly category: string,
    readonly members: readonly FeatureGroupMember[],
    private readonly resolve: FeatureViewResolver
  ) {
    this.kind = seed.kind || 'file'
    this.categoryKey = `category:${this.kind}`
    this.label = group.seedIdentifier || seed.identifiers[0] || baseName(seed.path)
    this.seedPath = group.seedPath ?? seed.path
  }

  get paths(): string[] {
    return this.members.map(member => member.path)
  }

  /** Every member's presentation. Reads all of them, so keep the answer for a list. */
  get memberViews(): ReadonlyMap<string, FeatureViewPresentation> {
    return new Map(
      this.members.map(member => [member.path, this.resolve(member.kind, member.role)])
    )
  }
}

/** How many members share each group of the presentation. */
export function memberGroupCounts(
  views: ReadonlyMap<string, FeatureViewPresentation>
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const { group } of views.values()) counts.set(group, (counts.get(group) ?? 0) + 1)
  return counts
}

/** Each file once, with the last entry for it. Nearly every feature has no file twice. */
function distinct(members: readonly FeatureGroupMember[]): readonly FeatureGroupMember[] {
  const byPath = new Map<string, FeatureGroupMember>()
  if (members.length > 1) for (const member of members) byPath.set(member.path, member)
  return members.length < 2 || byPath.size === members.length ? members : [...byPath.values()]
}

/** Synthetic identities include their group, so a shared asset remains visible in each feature. */
export function buildFeatureGroups(
  groups: readonly FeatureGroup[],
  resolve: FeatureViewResolver = resolveFeatureView
): FeatureGroupView[] {
  const features = new Map<string, FeatureGroupView>()
  const categories = new Map<string, string>()
  for (const group of groups) {
    const { members } = group
    const seed =
      members.find(member => member.path === group.seedPath) ??
      members.find(member => member.role === 'seed') ??
      members[0]
    if (!seed) continue
    const kind = seed.kind || 'file'
    let category = categories.get(kind)
    if (category === undefined) categories.set(kind, (category = resolve(kind).category))
    const key = `feature:${JSON.stringify([kind, group.seedPath ?? seed.path, group.seedIdentifier ?? ''])}`
    features.set(key, new FeatureGroupView(key, seed, group, category, distinct(members), resolve))
  }
  // There are few categories and many labels, so only labels are compared for each feature.
  const names = [...new Set(categories.values())].sort(collator.compare)
  const ranks = new Map<string, number>()
  names.forEach((name, index) =>
    ranks.set(
      name,
      index && !collator.compare(names[index - 1]!, name) ? ranks.get(names[index - 1]!)! : index
    )
  )
  const lists: FeatureGroupView[][] = names.map(() => [])
  for (const feature of features.values()) lists[ranks.get(feature.category)!]!.push(feature)
  return lists.flatMap(list =>
    list.sort(
      (a, b) =>
        collator.compare(a.label, b.label) || collator.compare(a.seedPath ?? '', b.seedPath ?? '')
    )
  )
}

/** The features that each file belongs to, by its normalized path. Most files only have one. */
export type FeaturesByPath = ReadonlyMap<string, FeatureGroupView | readonly FeatureGroupView[]>

export function indexFeatures(features: readonly FeatureGroupView[]): FeaturesByPath {
  const byPath = new Map<string, FeatureGroupView | FeatureGroupView[]>()
  for (const feature of features)
    for (const { path } of feature.members) {
      const key = normalizeDocumentPath(path)
      const known = byPath.get(key)
      if (!known) byPath.set(key, feature)
      else if (!Array.isArray(known)) {
        if (known !== feature) byPath.set(key, [known, feature])
      } else if (known.at(-1) !== feature) known.push(feature)
    }
  return byPath
}

/** The features of a file, by its normalized path. */
export function featuresAt(index: FeaturesByPath, path: string): readonly FeatureGroupView[] {
  const found = index.get(path)
  return !found ? [] : found instanceof FeatureGroupView ? [found] : found
}
