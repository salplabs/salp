import type { FeatureGroup, FeatureGroupMember } from '@salpland/ide-extension-api'
import { GRAPH_METRICS } from '@salpland/ui'

export const cardWidth = 200
export const cardHeight =
  GRAPH_METRICS.headerHeight + GRAPH_METRICS.bodyPadding * 2 + GRAPH_METRICS.rowHeight

function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const row = map.get(key)
  if (row) row.push(value)
  else map.set(key, [value])
}

export function layoutGroup(group: FeatureGroup) {
  const members = new Map(group.members.map(member => [member.path, member]))
  const paths = new Map<string, Set<string>>()
  for (const { from, to } of group.connections) {
    if (from === to || !members.has(from) || !members.has(to)) continue
    const targets = paths.get(from)
    if (targets) targets.add(to)
    else paths.set(from, new Set([to]))
  }

  // A breadth-first walk gives each reachable file its shortest distance from the seed.
  // Keep every edge, including the ones that lead back into an earlier level.
  const depth = new Map([[group.seedPath, 0]])
  const queue = [group.seedPath]
  const columns = new Map<number, FeatureGroupMember[]>()
  for (const from of queue) {
    const level = depth.get(from)!
    const member = members.get(from)
    if (member) append(columns, level, member)
    for (const to of paths.get(from) ?? []) {
      if (depth.has(to)) continue
      depth.set(to, level + 1)
      queue.push(to)
    }
  }
  for (const member of members.values()) {
    if (!depth.has(member.path)) append(columns, 0, member)
  }

  const rowStep = cardHeight + 24
  const columnStep = cardWidth + 76
  const rowCount = Array.from(columns.values()).reduce(
    (max, column) => Math.max(max, column.length),
    1
  )
  const nodes = [...columns].flatMap(([column, entries]) =>
    entries.map((member, row) => ({
      ...member,
      x: column * columnStep,
      y: (row + (rowCount - entries.length) / 2) * rowStep
    }))
  )
  const position = new Map(nodes.map(node => [node.path, node]))
  const wires = []
  for (const [from, targets] of paths) {
    for (const to of targets) {
      const mutual = paths.get(to)?.has(from) ?? false
      if (mutual && from > to) continue
      const source = position.get(from)!
      const target = position.get(to)!
      const forward = source.x <= target.x
      const x1 = source.x + (forward ? cardWidth : 0)
      const x2 = target.x + (source.x === target.x || !forward ? cardWidth : 0)
      const y1 = source.y + cardHeight / 2
      const y2 = target.y + cardHeight / 2
      const bend = source.x === target.x ? 32 : Math.min(100, Math.abs(x2 - x1) * 0.5)
      const c1 = x1 + (forward ? bend : -bend)
      const c2 = x2 + (source.x === target.x || !forward ? bend : -bend)
      wires.push({
        mutual,
        path: `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`
      })
    }
  }
  return {
    nodes,
    wires,
    width: columns.size ? (columns.size - 1) * columnStep + cardWidth : cardWidth,
    height: (rowCount - 1) * rowStep + cardHeight
  }
}
