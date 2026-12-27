import type { FlowDraftNode, FlowGraph, FlowGroup, FlowNode } from './flowModel'
import {
  FLOW_NODE_FREE,
  FLOW_NODE_KIND_SHIFT,
  flowDescendantIndices,
  flowDescendants,
  flowGraphIndex,
  flowNodeKindCode
} from './flowGraphIndex'
import { isPointerWithin } from '@salpland/json-source'
import {
  FLOW_METRICS,
  flowComponentHeight,
  flowGroupCardHeight,
  flowGroupSections,
  flowNodeSize
} from './flowNodeAnatomy'

export const FLOW_LAYOUT_FILE = 'salp/flow-layouts.json'
/** Version 2 sizes cards by their rows; version 1 positions are discarded on load. */
export const FLOW_LAYOUT_VERSION = 2

export type FlowLayout = {
  viewport: { x: number; y: number; scale: number }
  nodes: Record<string, { x: number; y: number }>
  groups: Record<string, { x: number; y: number; collapsed?: boolean }>
  collapsedNodes?: Record<string, boolean>
  /** Detached response nodes are unfinished Flow work and persist with layout. */
  draftNodes?: FlowDraftNode[]
}

type FlowLayoutDocument = {
  version: typeof FLOW_LAYOUT_VERSION
  layouts: Record<string, FlowLayout>
}

const LAYOUT_LEFT = 40
const LAYOUT_TOP = 40
const CARD_GAP = 40
const SIDE_GAP = 72
const COLUMN_GAP = 160
const TREE_GAP_X = 72
const TREE_GAP_Y = 24
const CHAIN_GAP = 56
const LAYOUT_CLEARANCE = 24

type FlowBox = { left: number; top: number; right: number; bottom: number }

function rectanglesOverlap(a: FlowBox, b: FlowBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

function layoutPosition(
  layout: Pick<FlowLayout, 'nodes' | 'groups'>,
  node: { id: string; x: number; y: number }
) {
  return layout.nodes[node.id] ?? { x: node.x, y: node.y }
}

function groupLayoutPosition(
  layout: Pick<FlowLayout, 'nodes' | 'groups'>,
  group: { id: string; x: number; y: number }
) {
  return layout.groups[group.id] ?? { x: group.x, y: group.y }
}

/** Free cards are every node that is not a group card or a component row inside one. */
function isFreeNode(node: FlowNode): boolean {
  return node.kind !== 'group' && node.kind !== 'component'
}

function nodeBox(
  graph: FlowGraph,
  layout: Pick<FlowLayout, 'nodes' | 'groups'>,
  node: FlowNode
): FlowBox {
  const position = layoutPosition(layout, node)
  const size = flowNodeSize(node, graph)
  return {
    left: position.x,
    top: position.y,
    right: position.x + size.width,
    bottom: position.y + size.height
  }
}

function cardBox(
  graph: FlowGraph,
  layout: Pick<FlowLayout, 'nodes' | 'groups'>,
  group: FlowGroup
): FlowBox {
  const position = groupLayoutPosition(layout, group)
  const height = flowGroupCardHeight(graph, group, Boolean(layout.groups[group.id]?.collapsed))
  return {
    left: position.x,
    top: position.y,
    right: position.x + FLOW_METRICS.groupWidth,
    bottom: position.y + height
  }
}

/** Detect free cards that cover a group card's components. */
export function flowLayoutHasNodeOcclusion(
  layout: Pick<FlowLayout, 'nodes' | 'groups'>,
  graph: FlowGraph
): boolean {
  const cards = graph.groups
    .filter(group => !group.visualOnly)
    .map(group => cardBox(graph, layout, group))
  return graph.nodes.filter(isFreeNode).some(node => {
    const box = nodeBox(graph, layout, node)
    return cards.some(card => rectanglesOverlap(card, box))
  })
}

// Earlier repairs can leave the placed cards out of vertical order. Advance
// the candidate during the scan, revisiting skipped cards only if it reaches them.
function clearTop(
  slot: number,
  order: Int32Array,
  count: number,
  left: Float64Array,
  right: Float64Array,
  top: Float64Array,
  bottom: Float64Array,
  gap: number
): number {
  const height = bottom[slot]! - top[slot]!
  let y = top[slot]!
  for (;;) {
    let skipped = Infinity
    const start = y
    for (let i = 0; i < count; i++) {
      const other = order[i]!
      if (
        other === slot ||
        left[slot]! >= right[other]! ||
        right[slot]! <= left[other]! ||
        y >= bottom[other]!
      )
        continue
      if (y + height > top[other]!) y = bottom[other]! + gap
      else skipped = Math.min(skipped, top[other]!)
    }
    if (y > start && y + height > skipped) continue
    return y
  }
}

/** Repair persisted or incrementally-created positions before rendering them. */
export function repairFlowLayout(graph: FlowGraph, layout: FlowLayout): FlowLayout {
  const next: FlowLayout = {
    ...layout,
    nodes: { ...layout.nodes },
    groups: Object.fromEntries(
      Object.entries(layout.groups).map(([id, position]) => [id, { ...position }])
    ) as FlowLayout['groups']
  }
  const index = flowGraphIndex(graph)
  const graphNodes = graph.nodes
  const nodeCount = graphNodes.length
  const { nodeIndex, childStart, childList, descriptor } = index

  // Pack all free-node and visible-group bounds into flat SoA Float64Arrays
  // so overlap resolution scans contiguous numeric columns. Nodes are
  // addressed by their dense index in `graph.nodes`; `freeOfNode` maps that to
  // the packed free slot (or -1), so the loops below never hash an id.
  const freeOfNode = new Int32Array(nodeCount).fill(-1)
  let freeCount = 0
  for (let i = 0; i < nodeCount; i++)
    if (descriptor[i]! & FLOW_NODE_FREE) freeOfNode[i] = freeCount++
  const freeNodes: FlowNode[] = new Array(freeCount)
  const freeNodeIdx = new Int32Array(freeCount)
  for (let i = 0; i < nodeCount; i++) {
    const slot = freeOfNode[i]!
    if (slot >= 0) {
      freeNodes[slot] = graphNodes[i]!
      freeNodeIdx[slot] = i
    }
  }
  const nodeLeft = new Float64Array(freeCount)
  const nodeTop = new Float64Array(freeCount)
  const nodeRight = new Float64Array(freeCount)
  const nodeBottom = new Float64Array(freeCount)
  const nodeDirty = new Uint8Array(freeCount)
  for (let i = 0; i < freeCount; i++) {
    const node = freeNodes[i]!
    const position = next.nodes[node.id] ?? node
    const size = flowNodeSize(node, graph)
    nodeLeft[i] = position.x
    nodeTop[i] = position.y
    nodeRight[i] = position.x + size.width
    nodeBottom[i] = position.y + size.height
  }

  const visibleGroups: FlowGroup[] = []
  for (let i = 0; i < graph.groups.length; i++) {
    const group = graph.groups[i]!
    if (!group.visualOnly) visibleGroups.push(group)
  }
  const cardCount = visibleGroups.length
  const cardLeft = new Float64Array(cardCount)
  const cardTop = new Float64Array(cardCount)
  const cardRight = new Float64Array(cardCount)
  const cardBottom = new Float64Array(cardCount)
  const cardDirty = new Uint8Array(cardCount)
  // Dense node index of every group member (-1 when the id is not a node).
  const cardMembers: Int32Array[] = new Array(cardCount)
  for (let i = 0; i < cardCount; i++) {
    const group = visibleGroups[i]!
    const position = next.groups[group.id] ?? group
    const height = flowGroupCardHeight(graph, group, Boolean(next.groups[group.id]?.collapsed))
    cardLeft[i] = position.x
    cardTop[i] = position.y
    cardRight[i] = position.x + FLOW_METRICS.groupWidth
    cardBottom[i] = position.y + height
    const members = new Int32Array(group.nodeIds.length)
    for (let m = 0; m < members.length; m++) members[m] = nodeIndex.get(group.nodeIds[m]!) ?? -1
    cardMembers[i] = members
  }

  // Incoming event conditions must remain before their event even when an
  // older layout preserves the event's previous (ungated) position.
  const conditionStamp = new Int32Array(nodeCount)
  const scratch: number[] = []
  let stampSerial = 0
  const eventCode = flowNodeKindCode('event')
  const filterCode = flowNodeKindCode('filter')
  for (let i = 0; i < freeCount; i++) {
    const gate = freeNodes[i]!
    if (descriptor[freeNodeIdx[i]!]! >>> FLOW_NODE_KIND_SHIFT !== filterCode) continue
    if (gate.flowTargetId !== gate.parentId) continue
    const targetNodeIdx = gate.flowTargetId ? nodeIndex.get(gate.flowTargetId) : undefined
    if (targetNodeIdx === undefined) continue
    if (descriptor[targetNodeIdx]! >>> FLOW_NODE_KIND_SHIFT !== eventCode) continue
    const targetSlot = freeOfNode[targetNodeIdx]!
    if (targetSlot < 0) continue
    const stamp = ++stampSerial
    scratch.length = 0
    scratch.push(freeNodeIdx[i]!)
    flowDescendantIndices(index, freeNodeIdx[i]!, scratch)
    let maxRight = -Infinity
    for (let c = 0; c < scratch.length; c++) {
      const nodeIdx = scratch[c]!
      conditionStamp[nodeIdx] = stamp
      const slot = freeOfNode[nodeIdx]!
      const right = slot >= 0 ? nodeRight[slot]! : nodeBox(graph, next, graphNodes[nodeIdx]!).right
      if (right > maxRight) maxRight = right
    }
    const delta = Math.max(0, maxRight + TREE_GAP_X - nodeLeft[targetSlot]!)
    if (!delta) continue
    scratch.length = 0
    scratch.push(targetNodeIdx)
    flowDescendantIndices(index, targetNodeIdx, scratch)
    for (let c = 0; c < scratch.length; c++) {
      const nodeIdx = scratch[c]!
      if (conditionStamp[nodeIdx] === stamp) continue
      const slot = freeOfNode[nodeIdx]!
      if (slot >= 0) {
        nodeLeft[slot] = nodeLeft[slot]! + delta
        nodeRight[slot] = nodeRight[slot]! + delta
        nodeDirty[slot] = 1
      } else {
        const node = graphNodes[nodeIdx]!
        const position = layoutPosition(next, node)
        next.nodes[node.id] = { x: position.x + delta, y: position.y }
      }
    }
  }

  // Cards grow when rows are added. Push a card and its subtree below any
  // card it now overlaps, so a new chip or step never hides a neighbor.
  // Placement order is by initial top. A placed card can only be overlapped by
  // later cards whose top is at least their initial top, so a placed card whose
  // bottom is at or above the sweep position leaves the active list; moving a
  // placed card's tree puts it back.
  const initialTop = nodeTop.slice()
  const state = new Uint8Array(freeCount) // 0 unplaced, 1 active, 2 retired
  const active = new Int32Array(freeCount)
  let activeCount = 0
  const freeOrder = new Int32Array(freeCount)
  for (let i = 0; i < freeCount; i++) freeOrder[i] = i
  freeOrder.sort((a, b) => nodeTop[a]! - nodeTop[b]!)

  const moveTree = (slot: number, dy: number, placed: number) => {
    nodeTop[slot] = nodeTop[slot]! + dy
    nodeBottom[slot] = nodeBottom[slot]! + dy
    nodeDirty[slot] = 1
    // A child placed before its parent can now hit even a retired neighbor.
    if (state[slot]) {
      const y = clearTop(
        slot,
        freeOrder,
        placed,
        nodeLeft,
        nodeRight,
        nodeTop,
        nodeBottom,
        LAYOUT_CLEARANCE
      )
      const extra = y - nodeTop[slot]!
      nodeTop[slot] = y
      nodeBottom[slot] = nodeBottom[slot]! + extra
      dy += extra
    }
    if (state[slot] === 2) {
      state[slot] = 1
      active[activeCount++] = slot
    }
    const nodeIdx = freeNodeIdx[slot]!
    for (let c = childStart[nodeIdx]!, end = childStart[nodeIdx + 1]!; c < end; c++) {
      const childSlot = freeOfNode[childList[c]!]!
      if (childSlot >= 0) moveTree(childSlot, dy, placed)
    }
  }

  for (let k = 0; k < freeCount; k++) {
    const slot = freeOrder[k]!
    const sweep = initialTop[slot]!
    let kept = 0
    for (let p = 0; p < activeCount; p++) {
      const other = active[p]!
      if (nodeBottom[other]! <= sweep) state[other] = 2
      else active[kept++] = other
    }
    activeCount = kept
    const y = clearTop(
      slot,
      active,
      activeCount,
      nodeLeft,
      nodeRight,
      nodeTop,
      nodeBottom,
      LAYOUT_CLEARANCE
    )
    if (y > nodeTop[slot]!) moveTree(slot, y - nodeTop[slot]!, k + 1)
    state[slot] = 1
    active[activeCount++] = slot
  }

  const ownStamp = new Int32Array(freeCount)
  // Cards grow when components gain pins or rows. Push a card below any card it now overlaps.
  const moveCard = (cardIdx: number, dx: number, dy: number) => {
    cardLeft[cardIdx] = cardLeft[cardIdx]! + dx
    cardRight[cardIdx] = cardRight[cardIdx]! + dx
    cardTop[cardIdx] = cardTop[cardIdx]! + dy
    cardBottom[cardIdx] = cardBottom[cardIdx]! + dy
    cardDirty[cardIdx] = 1
    const members = cardMembers[cardIdx]!
    for (let i = 0; i < members.length; i++) {
      const memberIdx = members[i]!
      if (memberIdx < 0) continue
      const freeIdx = freeOfNode[memberIdx]!
      if (freeIdx >= 0) {
        if (ownStamp[freeIdx] !== cardIdx + 1) continue
        nodeLeft[freeIdx] = nodeLeft[freeIdx]! + dx
        nodeRight[freeIdx] = nodeRight[freeIdx]! + dx
        nodeTop[freeIdx] = nodeTop[freeIdx]! + dy
        nodeBottom[freeIdx] = nodeBottom[freeIdx]! + dy
        nodeDirty[freeIdx] = 1
      } else {
        const node = graphNodes[memberIdx]!
        const nodePosition = layoutPosition(next, node)
        next.nodes[node.id] = { x: nodePosition.x + dx, y: nodePosition.y + dy }
      }
    }
  }

  const cardOrder = new Int32Array(cardCount)
  for (let i = 0; i < cardCount; i++) cardOrder[i] = i
  cardOrder.sort((a, b) => cardTop[a]! - cardTop[b]!)

  // Moving a group also moves its filters. Check the whole group against
  // free nodes and already placed groups before accepting a new position.
  const shiftPastNeighbors = (
    left: number,
    top: number,
    right: number,
    bottom: number,
    stamp: number,
    placed: number
  ) => {
    let dx = 0
    for (let i = 0; i < freeCount; i++) {
      if (
        ownStamp[i] !== stamp &&
        left < nodeRight[i]! &&
        right > nodeLeft[i]! &&
        top < nodeBottom[i]! &&
        bottom > nodeTop[i]!
      )
        dx = Math.max(dx, nodeRight[i]! + LAYOUT_CLEARANCE - left)
    }
    for (let p = 0; p < placed; p++) {
      const i = cardOrder[p]!
      if (
        left < cardRight[i]! &&
        right > cardLeft[i]! &&
        top < cardBottom[i]! &&
        bottom > cardTop[i]!
      )
        dx = Math.max(dx, cardRight[i]! + CARD_GAP - left)
    }
    return dx
  }
  for (let k = 0; k < cardCount; k++) {
    const cardIdx = cardOrder[k]!
    const members = cardMembers[cardIdx]!
    const stamp = cardIdx + 1
    for (let i = 0; i < members.length; i++) {
      const memberIdx = members[i]!
      const freeIdx = memberIdx < 0 ? -1 : freeOfNode[memberIdx]!
      // Moving an overlapping filter with its own group would preserve
      // the collision. Keep it anchored and move the group past it.
      if (
        freeIdx >= 0 &&
        (nodeRight[freeIdx]! <= cardLeft[cardIdx]! ||
          nodeLeft[freeIdx]! >= cardRight[cardIdx]! ||
          nodeBottom[freeIdx]! <= cardTop[cardIdx]! ||
          nodeTop[freeIdx]! >= cardBottom[cardIdx]!)
      )
        ownStamp[freeIdx] = stamp
    }
    const y = clearTop(cardIdx, cardOrder, k, cardLeft, cardRight, cardTop, cardBottom, CARD_GAP)
    if (y > cardTop[cardIdx]!) moveCard(cardIdx, 0, y - cardTop[cardIdx]!)
    for (;;) {
      let dx = shiftPastNeighbors(
        cardLeft[cardIdx]!,
        cardTop[cardIdx]!,
        cardRight[cardIdx]!,
        cardBottom[cardIdx]!,
        stamp,
        cardDirty[cardIdx] ? k : 0
      )
      if (cardDirty[cardIdx]) {
        for (let i = 0; i < members.length; i++) {
          const slot = freeOfNode[members[i]!]!
          if (slot >= 0 && ownStamp[slot] === stamp)
            dx = Math.max(
              dx,
              shiftPastNeighbors(
                nodeLeft[slot]!,
                nodeTop[slot]!,
                nodeRight[slot]!,
                nodeBottom[slot]!,
                stamp,
                k
              )
            )
        }
      }
      if (!(dx > 0)) break
      moveCard(cardIdx, dx, 0)
    }
  }

  for (let i = 0; i < freeCount; i++) {
    if (nodeDirty[i]) {
      next.nodes[freeNodes[i]!.id] = { x: nodeLeft[i]!, y: nodeTop[i]! }
    }
  }
  for (let i = 0; i < cardCount; i++) {
    if (cardDirty[i]) {
      const group = visibleGroups[i]!
      const x = cardLeft[i]!
      const y = cardTop[i]!
      next.groups[group.id] = { ...next.groups[group.id], x, y }
      if (next.nodes[group.id]) next.nodes[group.id] = { x, y }
    }
  }
  return next
}

/** Keep existing objects anchored while a source edit rebuilds the graph. */
export function preserveFlowLayoutPositions(
  layout: FlowLayout,
  snapshot: Pick<FlowLayout, 'nodes' | 'groups'>
): FlowLayout {
  const nodes = { ...layout.nodes }
  const groups = { ...layout.groups }
  for (const [id, position] of Object.entries(snapshot.nodes)) {
    if (id in nodes) nodes[id] = position
  }
  for (const [id, position] of Object.entries(snapshot.groups)) {
    if (id in groups) groups[id] = position
  }
  return { ...layout, nodes, groups }
}

/** Preserve positions and collapse state when a source-backed pointer changes. */
export function renameFlowLayoutPointer(
  layout: FlowLayout,
  previousPointer: string,
  nextPointer: string
): FlowLayout {
  const remapId = (id: string) => {
    const prefixEnd = id.indexOf(':') + 1
    const pointer = id.slice(prefixEnd)
    return isPointerWithin(pointer, previousPointer)
      ? `${id.slice(0, prefixEnd)}${nextPointer}${pointer.slice(previousPointer.length)}`
      : id
  }
  const remap = <T>(values: Record<string, T>): Record<string, T> => {
    const entries = Object.entries(values)
    return Object.fromEntries([
      ...entries.filter(([id]) => remapId(id) === id),
      ...entries.filter(([id]) => remapId(id) !== id).map(([id, value]) => [remapId(id), value])
    ])
  }
  return {
    ...layout,
    nodes: remap(layout.nodes),
    groups: remap(layout.groups),
    collapsedNodes: remap(layout.collapsedNodes ?? {})
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validPosition(value: unknown): value is { x: number; y: number; collapsed?: boolean } {
  return (
    isRecord(value) &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y)
  )
}

function normalizeLayout(value: unknown): FlowLayout | null {
  if (!isRecord(value)) return null
  const viewport = isRecord(value.viewport) ? value.viewport : {}
  const nodes = isRecord(value.nodes) ? value.nodes : {}
  const groups = isRecord(value.groups) ? value.groups : {}
  const collapsedNodes = isRecord(value.collapsedNodes) ? value.collapsedNodes : {}
  const draftNodes = Array.isArray(value.draftNodes)
    ? value.draftNodes.filter(
        (entry): entry is FlowDraftNode =>
          isRecord(entry) &&
          typeof entry.id === 'string' &&
          typeof entry.name === 'string' &&
          typeof entry.label === 'string' &&
          Object.prototype.hasOwnProperty.call(entry, 'value')
      )
    : []
  const normalizedNodes: FlowLayout['nodes'] = {}
  const normalizedGroups: FlowLayout['groups'] = {}
  for (const [id, position] of Object.entries(nodes))
    if (validPosition(position)) normalizedNodes[id] = position
  for (const [id, position] of Object.entries(groups)) {
    if (!validPosition(position)) continue
    normalizedGroups[id] = {
      ...position,
      ...(typeof position.collapsed === 'boolean' ? { collapsed: position.collapsed } : {})
    }
  }
  return {
    viewport: {
      x: typeof viewport.x === 'number' ? viewport.x : 0,
      y: typeof viewport.y === 'number' ? viewport.y : 0,
      scale: typeof viewport.scale === 'number' && viewport.scale > 0 ? viewport.scale : 1
    },
    nodes: normalizedNodes,
    groups: normalizedGroups,
    ...(Object.keys(collapsedNodes).length
      ? {
          collapsedNodes: Object.fromEntries(
            Object.entries(collapsedNodes).filter(([, collapsed]) => typeof collapsed === 'boolean')
          ) as Record<string, boolean>
        }
      : {}),
    ...(draftNodes.length ? { draftNodes } : {})
  }
}

/**
 * Generated layout: one column of group cards (state), then one left-to-right
 * chain per event (behavior). Components trigger events to their right and
 * events change groups through chips, so wires rarely cross the canvas.
 */
export function defaultFlowLayout(graph?: FlowGraph): FlowLayout {
  const empty: FlowLayout = {
    viewport: { x: 0, y: 0, scale: 1 },
    nodes: {},
    groups: {},
    collapsedNodes: {},
    draftNodes: []
  }
  if (!graph) return empty

  const nodes: FlowLayout['nodes'] = {}
  const groups: FlowLayout['groups'] = {}
  const index = flowGraphIndex(graph)
  const size = (node: FlowNode) => flowNodeSize(node, graph)
  const childrenOf = (id: string) =>
    (index.children.get(id) ?? []).filter(node => isFreeNode(node) && node.flowTargetId !== id)
  // A gate's members hang below it, so the gate's wire to its target stays clear.
  const hangsBelow = (node: FlowNode) =>
    node.kind === 'filter' &&
    Boolean(node.flowTargetId || node.flowEventPointer) &&
    childrenOf(node.id).length > 0
  const heights = new Map<string, number>()
  const treeHeight = (node: FlowNode): number => {
    const cached = heights.get(node.id)
    if (cached !== undefined) return cached
    const children = childrenOf(node.id).reduce((total, child) => total + treeHeight(child), 0)
    const height = hangsBelow(node)
      ? size(node).height + TREE_GAP_Y + children
      : Math.max(size(node).height + TREE_GAP_Y, children)
    heights.set(node.id, height)
    return height
  }
  const treeWidth = (node: FlowNode): number => {
    const children = childrenOf(node.id)
    return (
      size(node).width + (children.length ? TREE_GAP_X + Math.max(...children.map(treeWidth)) : 0)
    )
  }
  const placeTree = (node: FlowNode, x: number, y: number) => {
    if (nodes[node.id]) return
    nodes[node.id] = { x, y }
    let childY = hangsBelow(node) ? y + size(node).height + TREE_GAP_Y : y
    for (const child of childrenOf(node.id)) {
      placeTree(child, x + size(node).width + TREE_GAP_X, childY)
      childY += treeHeight(child)
    }
  }

  // Groups appear in the order events first change them, so a chain's chips
  // name cards in reading order. Unreferenced groups and permutations follow.
  const events = graph.nodes.filter(node => node.kind === 'event')
  const cards = graph.groups.filter(group => !group.visualOnly)
  const referencedOrder = new Map<string, number>()
  for (const event of events) {
    for (const node of [event, ...flowDescendants(graph, event.id)]) {
      for (const edge of index.edgesByNode.get(node.id) ?? []) {
        if (
          edge.from === node.id &&
          (edge.connectionType === 'group-add' || edge.connectionType === 'group-remove') &&
          !referencedOrder.has(edge.to)
        )
          referencedOrder.set(edge.to, referencedOrder.size)
      }
    }
  }
  const rank = (group: FlowGroup) =>
    group === cards[0]
      ? -1
      : group.id.endsWith(':components')
        ? Infinity
        : (referencedOrder.get(group.id) ?? referencedOrder.size)
  const ordered = [...cards].sort((a, b) => rank(a) - rank(b))

  const cardRight = LAYOUT_LEFT + FLOW_METRICS.groupWidth
  let y = LAYOUT_TOP
  let sideRight = cardRight
  for (const group of ordered) {
    const permutation = group.id.endsWith(':components')
      ? index.nodes.get(group.id.slice(0, -':components'.length))
      : undefined
    if (permutation) {
      placeTree(permutation, LAYOUT_LEFT, y)
      sideRight = Math.max(sideRight, LAYOUT_LEFT + treeWidth(permutation))
      y += treeHeight(permutation)
    }
    groups[group.id] = { x: LAYOUT_LEFT, y }
    if (index.nodes.get(group.id)?.kind === 'group') nodes[group.id] = { x: LAYOUT_LEFT, y }
    let row = y + FLOW_METRICS.groupHeaderHeight + FLOW_METRICS.groupPadding
    let side = y
    const sections = flowGroupSections(graph, group)
    for (const section of sections) {
      if (section.group) row += FLOW_METRICS.groupSectionHeight
      for (const component of section.components) {
        nodes[component.id] = { x: LAYOUT_LEFT + FLOW_METRICS.groupPadding, y: row }
        for (const filter of (index.children.get(component.id) ?? []).filter(isFreeNode)) {
          const top = Math.max(row, side)
          placeTree(filter, cardRight + SIDE_GAP, top)
          side = top + treeHeight(filter)
          sideRight = Math.max(sideRight, cardRight + SIDE_GAP + treeWidth(filter))
        }
        row += flowComponentHeight(component)
      }
    }
    y = Math.max(y + flowGroupCardHeight(graph, group, false, sections), side) + CARD_GAP
  }

  // Events sit beside whatever triggers them; built-in spawn events lead.
  const triggerY = (event: FlowNode): number => {
    if (event.summary === 'minecraft:entity_spawned') return -Infinity
    const targets = new Set([
      event.id,
      ...(index.children.get(event.id) ?? [])
        .filter(node => node.flowTargetId === event.id)
        .map(node => node.id)
    ])
    const sources: number[] = []
    for (const target of targets)
      for (const edge of index.edgesByNode.get(target) ?? []) {
        if (edge.kind !== 'event' || edge.to !== target) continue
        const y = nodes[edge.from]?.y
        if (y !== undefined) sources.push(y)
      }
    return sources.length ? Math.min(...sources) : Infinity
  }
  const chains = events
    .map((event, order) => ({ event, order, key: triggerY(event) }))
    .sort((a, b) => a.key - b.key || a.order - b.order)
  const gatesOf = (event: FlowNode) =>
    (index.children.get(event.id) ?? []).filter(
      node => node.kind === 'filter' && node.flowTargetId === event.id
    )
  const gateWidth = Math.max(0, ...events.flatMap(event => gatesOf(event).map(treeWidth)))
  const chainLeft = sideRight + COLUMN_GAP
  const eventX = chainLeft + (gateWidth ? gateWidth + TREE_GAP_X : 0)
  let chainY = LAYOUT_TOP
  for (const { event } of chains) {
    placeTree(event, eventX, chainY)
    let gateY = chainY
    for (const gate of gatesOf(event)) {
      placeTree(gate, chainLeft, gateY)
      gateY += treeHeight(gate)
    }
    chainY = Math.max(chainY + treeHeight(event), gateY) + CHAIN_GAP
  }

  // Drafts and future node kinds stay visible below everything else.
  let fallbackY = Math.max(y, chainY)
  for (const node of graph.nodes) {
    if (nodes[node.id] || !isFreeNode(node)) continue
    placeTree(node, chainLeft, fallbackY)
    fallbackY += treeHeight(node)
  }
  return repairFlowLayout(graph, { ...empty, nodes, groups })
}

/** Version 1 sidecars sized cards differently; keep their work but regenerate positions. */
function migrateLayout(layout: FlowLayout): FlowLayout {
  return { ...layout, nodes: {}, groups: {} }
}

export function parseFlowLayoutDocument(source: string): FlowLayoutDocument {
  const parsed = JSON.parse(source) as unknown
  if (
    !isRecord(parsed) ||
    (parsed.version !== FLOW_LAYOUT_VERSION && parsed.version !== 1) ||
    !isRecord(parsed.layouts)
  ) {
    throw new Error('Flow layout file has an unsupported format.')
  }
  const layouts: Record<string, FlowLayout> = {}
  for (const [path, value] of Object.entries(parsed.layouts)) {
    const layout = normalizeLayout(value)
    if (!layout) throw new Error(`Flow layout for ${JSON.stringify(path)} must be an object.`)
    layouts[path] = parsed.version === 1 ? migrateLayout(layout) : layout
  }
  return { version: FLOW_LAYOUT_VERSION, layouts }
}

export function serializeFlowLayoutDocument(layouts: Record<string, FlowLayout>): string {
  return `${JSON.stringify({ version: FLOW_LAYOUT_VERSION, layouts }, null, 2)}\n`
}
