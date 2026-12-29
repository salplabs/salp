import type { FeatureGroup, FeatureGroupMember } from '@salpland/ide-extension-api'

/**
 * Where the files of a feature go: in columns by how many steps they are from the file that was
 * asked for, and every column in the middle. Files that nothing leads to are in the first one.
 */
export function layoutGroup(
  group: FeatureGroup,
  { width, height }: { width: number; height: number }
) {
  const members = new Map(group.members.map(member => [member.path, member]))
  const targets = new Map<string, Set<string>>()
  for (const { from, to } of group.connections) {
    if (from === to || !members.has(from) || !members.has(to)) continue
    targets.set(from, (targets.get(from) ?? new Set()).add(to))
  }
  const depth = new Map([[group.seedPath, 0]])
  // A map can grow while it is read, so this visits what it finds.
  for (const [from, level] of depth)
    for (const to of targets.get(from) ?? []) if (!depth.has(to)) depth.set(to, level + 1)
  const columns: FeatureGroupMember[][] = []
  for (const member of members.values()) (columns[depth.get(member.path) ?? 0] ??= []).push(member)
  const longest = Math.max(1, ...columns.map(column => column.length))
  const step = height + 24
  return {
    nodes: columns.flatMap((column, level) =>
      column.map((member, row) => ({
        member,
        x: level * (width + 90),
        y: (row + (longest - column.length) / 2) * step
      }))
    ),
    targets
  }
}
