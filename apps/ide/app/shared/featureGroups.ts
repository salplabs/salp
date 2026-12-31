import {
  resolveFeatureView,
  type FeatureViewPresentation,
  type FeatureViewResolver
} from '@salplabs/ide-runtime/browser/shell'
import type { FeatureGroup, FeatureGroupMember } from '@salplabs/ide-runtime/protocol'
import { baseName } from '~/utils/fileTree'

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export type FeatureGroupView = {
  key: string
  categoryKey: string
  category: string
  kind: string
  label: string
  seedPath: string | null
  members: FeatureGroupMember[]
  memberViews: ReadonlyMap<string, FeatureViewPresentation>
  memberGroupCounts: ReadonlyMap<string, number>
  paths: string[]
}

/** Synthetic identities include their group, so a shared asset remains visible in each feature. */
export function buildFeatureGroups(
  groups: readonly FeatureGroup[],
  resolve: FeatureViewResolver = resolveFeatureView
): FeatureGroupView[] {
  const features = new Map<string, FeatureGroupView>()
  for (const group of groups) {
    const seed =
      group.members.find(member => member.path === group.seedPath) ??
      group.members.find(member => member.role === 'seed') ??
      group.members[0]
    if (!seed) continue
    const kind = seed.kind || 'file'
    const key = `feature:${JSON.stringify([kind, group.seedPath ?? seed.path, group.seedIdentifier ?? ''])}`
    const members = [...new Map(group.members.map(member => [member.path, member])).values()]
    const memberViews = new Map(
      members.map(member => [member.path, resolve(member.kind, member.role)])
    )
    const memberGroupCounts = new Map<string, number>()
    for (const view of memberViews.values()) {
      memberGroupCounts.set(view.group, (memberGroupCounts.get(view.group) ?? 0) + 1)
    }
    features.set(key, {
      key,
      kind,
      categoryKey: `category:${kind}`,
      category: resolve(kind).category,
      label: group.seedIdentifier || seed.identifiers[0] || baseName(seed.path),
      seedPath: group.seedPath ?? seed.path,
      members,
      memberViews,
      memberGroupCounts,
      paths: members.map(member => member.path)
    })
  }
  return [...features.values()].sort(
    (a, b) =>
      collator.compare(a.category, b.category) ||
      collator.compare(a.label, b.label) ||
      collator.compare(a.seedPath ?? '', b.seedPath ?? '')
  )
}
