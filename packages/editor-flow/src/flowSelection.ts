import type { FlowLayout } from './flowLayouts'
import { flowGraphIndex } from './flowGraphIndex'
import { pushTo } from './pushTo'
import type { FlowGraph, FlowGroup, FlowNode } from './flowModel'

export type FlowSelection = {
  ids: Set<string>
  primaryId: string | null
}

/** Keep the primary selection inside the selected-id set after every toggle. */
export function updateFlowSelection(
  current: ReadonlySet<string>,
  nodeId: string,
  additive: boolean
): FlowSelection {
  if (!additive) return { ids: new Set([nodeId]), primaryId: nodeId }
  const ids = new Set(current)
  if (ids.has(nodeId)) ids.delete(nodeId)
  else ids.add(nodeId)
  return {
    ids,
    primaryId: ids.has(nodeId) ? nodeId : ([...ids].at(-1) ?? null)
  }
}

function parentPointer(pointer: string): string {
  const end = pointer.lastIndexOf('/')
  return end <= 0 ? '' : pointer.slice(0, end)
}

function pointerDepth(pointer: string): number {
  return pointer.split('/').length
}

/**
 * Order source removals so descendants and high array indexes are removed
 * before their parents/lower siblings. This keeps JSON pointers valid across
 * a multi-delete transaction.
 */
export function flowNodesInRemovalOrder(nodes: readonly FlowNode[]): FlowNode[] {
  return [...nodes].sort((left, right) => {
    const depth = pointerDepth(right.pointer) - pointerDepth(left.pointer)
    if (depth) return depth
    if (parentPointer(left.pointer) === parentPointer(right.pointer)) {
      const leftIndex = Number(left.pointer.slice(left.pointer.lastIndexOf('/') + 1))
      const rightIndex = Number(right.pointer.slice(right.pointer.lastIndexOf('/') + 1))
      if (Number.isInteger(leftIndex) && Number.isInteger(rightIndex)) return rightIndex - leftIndex
    }
    return right.pointer.localeCompare(left.pointer)
  })
}

/**
 * Translate a mixed node/group selection exactly once per visual object.
 * During a drag, pass the layout from pointer-down with the total delta;
 * translating the previous frame again would accelerate the selection.
 */
export function translateFlowSelection(
  layout: FlowLayout,
  graph: FlowGraph,
  selectedIds: ReadonlySet<string>,
  delta: { x: number; y: number }
): FlowLayout {
  if ((!delta.x && !delta.y) || selectedIds.size === 0) return layout

  const index = flowGraphIndex(graph)
  const nodes = { ...layout.nodes }
  const groups = { ...layout.groups }
  const shift = (position: { x: number; y: number }) => ({
    x: position.x + delta.x,
    y: position.y + delta.y
  })

  // A group nested in another selected group moves with its outermost ancestor.
  const topLevelGroups: FlowGroup[] = []
  const childGroups = new Map<string, FlowGroup[]>()
  for (const group of graph.groups) {
    if (group.parentGroupId) pushTo(childGroups, group.parentGroupId, group)
    if (!selectedIds.has(group.id)) continue
    let parentId = group.parentGroupId
    while (parentId && !(selectedIds.has(parentId) && index.groups.has(parentId)))
      parentId = index.groups.get(parentId)?.parentGroupId
    if (!parentId) topLevelGroups.push(group)
  }

  const moved = new Set<string>()
  const pending = [...topLevelGroups]
  for (let next = 0; next < pending.length; next++) {
    const group = pending[next]!
    moved.add(group.id)
    for (const id of group.nodeIds) {
      moved.add(id)
      const position = layout.nodes[id]
      if (position) nodes[id] = shift(position)
    }
    const position =
      layout.groups[group.id] ??
      (next < topLevelGroups.length ? { x: group.x, y: group.y } : undefined)
    if (position) {
      groups[group.id] = { ...position, ...shift(position) }
      if (nodes[group.id]) nodes[group.id] = shift(position)
    }
    const nested = childGroups.get(group.id)
    if (nested) pending.push(...nested)
  }

  for (const id of selectedIds) {
    if (moved.has(id)) continue
    const node = index.nodes.get(id)
    if (node && node.kind !== 'group') nodes[id] = shift(layout.nodes[id] ?? node)
  }
  return { ...layout, nodes, groups }
}

export const FLOW_GRID_SIZE = 20

export function snapFlowCoordinate(value: number, grid = FLOW_GRID_SIZE): number {
  return Math.round(value / grid) * grid
}

/**
 * Snap a drag so the dragged item's origin lands on the grid. The same delta
 * moves the rest of the selection, preserving relative offsets.
 */
export function snapFlowDelta(
  origin: { x: number; y: number },
  delta: { x: number; y: number },
  grid = FLOW_GRID_SIZE
): { x: number; y: number } {
  return {
    x: snapFlowCoordinate(origin.x + delta.x, grid) - origin.x,
    y: snapFlowCoordinate(origin.y + delta.y, grid) - origin.y
  }
}

export type FlowAlignMode =
  | 'left'
  | 'center'
  | 'right'
  | 'top'
  | 'middle'
  | 'bottom'
  | 'distribute-horizontal'
  | 'distribute-vertical'

type AlignRect = { x: number; y: number; width: number; height: number }

/** Align or evenly distribute card positions. Requires two (align) or three (distribute) items. */
export function alignFlowNodes(
  layout: FlowLayout,
  rects: Pick<ReadonlyMap<string, AlignRect>, 'get' | 'has'>,
  ids: readonly string[],
  mode: FlowAlignMode
): FlowLayout {
  const items = ids.flatMap(id => (rects.has(id) ? [{ id, rect: rects.get(id)! }] : []))
  const distribute = mode.startsWith('distribute')
  if (items.length < (distribute ? 3 : 2)) return layout
  const nodes = { ...layout.nodes }
  const set = (id: string, x: number, y: number) => {
    nodes[id] = { x: Math.round(x), y: Math.round(y) }
  }
  const left = Math.min(...items.map(({ rect }) => rect.x))
  const right = Math.max(...items.map(({ rect }) => rect.x + rect.width))
  const top = Math.min(...items.map(({ rect }) => rect.y))
  const bottom = Math.max(...items.map(({ rect }) => rect.y + rect.height))
  if (mode === 'distribute-horizontal' || mode === 'distribute-vertical') {
    const horizontal = mode === 'distribute-horizontal'
    const sorted = [...items].sort((a, b) =>
      horizontal ? a.rect.x - b.rect.x : a.rect.y - b.rect.y
    )
    const occupied = sorted.reduce(
      (sum, { rect }) => sum + (horizontal ? rect.width : rect.height),
      0
    )
    const gap = ((horizontal ? right - left : bottom - top) - occupied) / (sorted.length - 1)
    let cursor = horizontal ? left : top
    for (const { id, rect } of sorted) {
      if (horizontal) set(id, cursor, rect.y)
      else set(id, rect.x, cursor)
      cursor += (horizontal ? rect.width : rect.height) + gap
    }
    return { ...layout, nodes }
  }
  for (const { id, rect } of items) {
    if (mode === 'left') set(id, left, rect.y)
    else if (mode === 'right') set(id, right - rect.width, rect.y)
    else if (mode === 'center') set(id, (left + right) / 2 - rect.width / 2, rect.y)
    else if (mode === 'top') set(id, rect.x, top)
    else if (mode === 'bottom') set(id, rect.x, bottom - rect.height)
    else set(id, rect.x, (top + bottom) / 2 - rect.height / 2)
  }
  return { ...layout, nodes }
}
