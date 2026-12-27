import {
  flowAncestors,
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  type FlowDraftNode,
  type FlowGraph,
  defaultFlowLayout,
  repairFlowLayout,
  type FlowLayout
} from '@salpland/editor-flow'
import { visibleFlowPosition, type FlowViewport } from '@salpland/editor-flow'

export function cloneFlowDraftNodes(nodes: readonly FlowDraftNode[]): FlowDraftNode[] {
  // Draft values and schemas are replaced immutably by the editor; cloning the
  // record is enough to keep journal and persistence snapshots independent.
  return nodes.map(node => ({ ...node }))
}

export function cloneFlowLayout(
  value: FlowLayout,
  drafts: readonly FlowDraftNode[] = value.draftNodes ?? []
): FlowLayout {
  return {
    viewport: { ...value.viewport },
    nodes: Object.fromEntries(
      Object.entries(value.nodes).map(([id, position]) => [id, { ...position }])
    ),
    groups: Object.fromEntries(
      Object.entries(value.groups).map(([id, position]) => [id, { ...position }])
    ),
    collapsedNodes: { ...value.collapsedNodes },
    draftNodes: cloneFlowDraftNodes(drafts)
  }
}

function samePositions(left: FlowLayout, right: FlowLayout): boolean {
  return (
    JSON.stringify(left.nodes) === JSON.stringify(right.nodes) &&
    JSON.stringify(left.groups) === JSON.stringify(right.groups)
  )
}

/**
 * Combine a stored layout with generated defaults for the current graph.
 * `repaired` reports that stored positions had to change (overlaps, new
 * card sizes), which makes the layout dirty so the fix is persisted.
 */
export function mergeFlowLayout(
  graph: FlowGraph,
  stored: FlowLayout | undefined,
  drafts: readonly FlowDraftNode[]
): { layout: FlowLayout; repaired: boolean } {
  const generated = defaultFlowLayout(graph)
  const merged: FlowLayout = stored
    ? {
        viewport: stored.viewport,
        nodes: { ...generated.nodes, ...stored.nodes },
        groups: { ...generated.groups, ...stored.groups },
        collapsedNodes: { ...generated.collapsedNodes, ...stored.collapsedNodes },
        draftNodes: cloneFlowDraftNodes(drafts)
      }
    : { ...generated, draftNodes: cloneFlowDraftNodes(drafts) }
  const layout = repairFlowLayout(graph, merged)
  return { layout, repaired: Boolean(stored) && !samePositions(merged, layout) }
}

/**
 * Place nodes and groups that appeared since the layout was created.
 *
 * New items use their semantic default position first so the root → event →
 * group hierarchy matches a fresh graph; the viewport is never refit, because
 * every add/connect action would otherwise jump the canvas. Collapsed
 * ancestors of new nodes are expanded so additions are visible.
 * Returns null when nothing is missing.
 */
export function extendFlowLayout(
  graph: FlowGraph,
  layout: FlowLayout,
  viewport: FlowViewport,
  canvas: { width: number; height: number }
): FlowLayout | null {
  // Existing complete layouts need no generated positions. Source-only edits
  // otherwise run the full layout/repair algorithm just to discard its result.
  if (
    graph.nodes.every(node => Boolean(layout.nodes[node.id])) &&
    graph.groups.every(group => group.visualOnly || Boolean(layout.groups[group.id]))
  )
    return null
  const generated = defaultFlowLayout(graph)
  const missingGroupIds = Object.keys(generated.groups).filter(id => !layout.groups[id])
  const missingNodeIds = Object.keys(generated.nodes).filter(id => !layout.nodes[id])
  if (!missingGroupIds.length && !missingNodeIds.length) return null
  const groupSize = { width: 390, height: 180 }
  const missingGroups = Object.fromEntries(
    missingGroupIds.map((id, index) => [
      id,
      generated.groups[id] ?? visibleFlowPosition(viewport, canvas, groupSize, index)
    ])
  )
  const groupIds = new Set(graph.groups.map(group => group.id))
  const missingNodes = Object.fromEntries(
    missingNodeIds.map((id, index) => [
      id,
      groupIds.has(id)
        ? (missingGroups[id] ??
          layout.groups[id] ??
          generated.groups[id] ??
          visibleFlowPosition(viewport, canvas, groupSize, index))
        : (generated.nodes[id] ??
          visibleFlowPosition(
            viewport,
            canvas,
            { width: FLOW_NODE_WIDTH, height: FLOW_NODE_HEIGHT },
            index + missingGroupIds.length
          ))
    ])
  )
  const groups: FlowLayout['groups'] = { ...layout.groups, ...missingGroups }
  const expanded = new Set<string>()
  for (const id of missingNodeIds) {
    for (const ancestor of flowAncestors(graph, id)) {
      if (ancestor.kind === 'group' && groups[ancestor.id]?.collapsed) {
        groups[ancestor.id] = { ...groups[ancestor.id]!, collapsed: false }
      }
      expanded.add(ancestor.id)
    }
  }
  const collapsedNodes = Object.fromEntries(
    Object.entries(layout.collapsedNodes ?? {}).filter(([id]) => !expanded.has(id))
  )
  return repairFlowLayout(graph, {
    ...layout,
    nodes: { ...layout.nodes, ...missingNodes },
    groups,
    collapsedNodes
  })
}

/** Expand every collapsed group and response tree that hides a node. */
export function revealFlowNode(
  graph: FlowGraph,
  layout: FlowLayout,
  nodeId: string
): FlowLayout | null {
  const groups = { ...layout.groups }
  const ancestors = new Set<string>()
  let changed = false
  for (const ancestor of flowAncestors(graph, nodeId)) {
    ancestors.add(ancestor.id)
    if (ancestor.kind === 'group' && groups[ancestor.id]?.collapsed) {
      groups[ancestor.id] = { ...groups[ancestor.id]!, collapsed: false }
      changed = true
    }
    if (layout.collapsedNodes?.[ancestor.id]) changed = true
  }
  const collapsedNodes = Object.fromEntries(
    Object.entries(layout.collapsedNodes ?? {}).filter(([id]) => !ancestors.has(id))
  )
  return changed ? { ...layout, groups, collapsedNodes } : null
}
