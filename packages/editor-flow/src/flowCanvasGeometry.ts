import { flowPortSide, type FlowConnectorSide } from './flowConnectorGeometry'
import {
  FLOW_METRICS,
  flowComponentHeight,
  flowGroupCardHeight,
  flowGroupSections,
  flowNodeRows,
  flowNodeSize,
  isFlowGroupPort
} from './flowNodeAnatomy'
import { flowGraphIndex } from './flowGraphIndex'
import type { FlowLayout } from './flowLayouts'
import type { FlowEdge, FlowGraph, FlowGroup, FlowNode, FlowPort } from './flowModel'

export type FlowRect = { x: number; y: number; width: number; height: number }
export type FlowPoint = { x: number; y: number }

type FlowPortPlacement = {
  side: FlowConnectorSide
  /** World position of the pin row's top-left corner. */
  lane: FlowPoint
  /** World position of the pin's center (wire endpoint), on the card edge. */
  anchor: FlowPoint
}

/** Id-keyed measurements. Each read returns a fresh value computed from the packed columns. */
type FlowPlacements<T> = Pick<ReadonlyMap<string, T>, 'get' | 'has' | 'values' | 'size'>

/**
 * Everything about a canvas that does not change while cards move.
 *
 * A card is an item with its own position: a group card, a free node, or a
 * component being dragged out of its group. Every rect and pin belongs to one
 * card and is stored as an offset from it, so moving a card changes two numbers.
 */
type FlowCanvasAnatomy = {
  graph: FlowGraph
  floating: ReadonlySet<string>
  /** Groups first, then nodes; `groupCards` is the number of groups. */
  cards: readonly (FlowGroup | FlowNode)[]
  groupCards: number
  collapsed: Uint8Array
  /** Rect slots: nodes by their graph index, followed by group cards and sections. */
  groupSlots: ReadonlyMap<string, number>
  rectCard: Int32Array
  /** Offset and size per rect slot: dx, dy, width, height. */
  rects: Float64Array
  portSlots: ReadonlyMap<string, number>
  portCard: Int32Array
  /** Anchor offset per port slot: dx, dy. */
  portOffsets: Float64Array
  portSides: readonly FlowConnectorSide[]
}

/**
 * Every world-space measurement a canvas frame needs. Rendering, hit testing,
 * edges, fit-to-view and the minimap all read from here so they cannot disagree.
 */
export type FlowCanvasGeometry = {
  nodes: FlowPlacements<FlowRect>
  groups: FlowPlacements<FlowRect>
  ports: FlowPlacements<FlowPortPlacement>
  anatomy: FlowCanvasAnatomy
  /** World x, y per card. */
  positions: Float64Array
}

type FlowGeometryOptions = {
  /** Components being dragged out of their card follow their layout position instead of their row. */
  floating?: ReadonlySet<string>
  /** Geometry of the previous revision; its anatomy is reused while only positions changed. */
  previous?: FlowCanvasGeometry
}

const NO_FLOATING: ReadonlySet<string> = new Set()

type LayoutPositions = Pick<FlowLayout, 'nodes' | 'groups'>

export function flowLayoutNodePosition(
  layout: LayoutPositions,
  node: Pick<FlowNode, 'id' | 'x' | 'y'>
): FlowPoint {
  return layout.nodes[node.id] ?? { x: node.x, y: node.y }
}

export function flowLayoutGroupPosition(
  layout: LayoutPositions,
  group: Pick<FlowGroup, 'id' | 'x' | 'y'>
): FlowPoint {
  const position = layout.groups[group.id]
  return position ? { x: position.x, y: position.y } : { x: group.x, y: group.y }
}

/** Lay out every card around its own origin. */
function compileAnatomy(
  graph: FlowGraph,
  layout: LayoutPositions,
  floating: ReadonlySet<string>
): FlowCanvasAnatomy {
  const { nodeIndex } = flowGraphIndex(graph)
  const nodeCount = graph.nodes.length
  const cards: (FlowGroup | FlowNode)[] = graph.groups.filter(group => !group.visualOnly)
  const groupCards = cards.length
  const collapsed = new Uint8Array(groupCards)
  const groupSlots = new Map<string, number>()
  const slotCount = nodeCount + graph.groups.length
  const rectCard = new Int32Array(slotCount).fill(-1)
  const rects = new Float64Array(slotCount * 4)
  const portSlots = new Map<string, number>()
  const portCard: number[] = []
  const portOffsets: number[] = []
  const portSides: FlowConnectorSide[] = []

  const setRect = (slot: number, card: number, rect: FlowRect) => {
    rectCard[slot] = card
    rects[slot * 4] = rect.x
    rects[slot * 4 + 1] = rect.y
    rects[slot * 4 + 2] = rect.width
    rects[slot * 4 + 3] = rect.height
  }
  const setGroupRect = (id: string, card: number, rect: FlowRect) => {
    const slot = groupSlots.get(id) ?? nodeCount + groupSlots.size
    groupSlots.set(id, slot)
    setRect(slot, card, rect)
  }
  const place = (port: FlowPort, card: number, rect: FlowRect, centerY: number) => {
    const slot = portSlots.get(port.id) ?? portSlots.size
    const side = flowPortSide('', port.direction, port.connectionType)
    portSlots.set(port.id, slot)
    portCard[slot] = card
    portOffsets[slot * 2] = side === 'right' ? rect.x + rect.width : rect.x
    portOffsets[slot * 2 + 1] = centerY
    portSides[slot] = side
  }

  for (let card = 0; card < groupCards; card++) {
    const group = cards[card] as FlowGroup
    const isCollapsed = Boolean(layout.groups[group.id]?.collapsed)
    collapsed[card] = isCollapsed ? 1 : 0
    const sections = flowGroupSections(graph, group)
    const width = FLOW_METRICS.groupWidth
    const cardRect = {
      x: 0,
      y: 0,
      width,
      height: flowGroupCardHeight(graph, group, isCollapsed, sections)
    }
    setGroupRect(group.id, card, cardRect)
    const groupSlot = nodeIndex.get(group.id)
    const groupNode = groupSlot === undefined ? undefined : graph.nodes[groupSlot]
    if (groupSlot !== undefined && groupNode?.kind === 'group') {
      setRect(groupSlot, card, cardRect)
      for (const port of groupNode.ports ?? [])
        place(port, card, cardRect, FLOW_METRICS.groupHeaderHeight / 2)
    }
    let cursor = FLOW_METRICS.groupHeaderHeight + FLOW_METRICS.groupPadding
    for (const section of sections) {
      const sectionTop = cursor
      if (section.group) cursor += FLOW_METRICS.groupSectionHeight
      for (const component of section.components) {
        const height = flowComponentHeight(component)
        const row = isCollapsed
          ? { x: 0, y: 0, width, height: FLOW_METRICS.groupHeaderHeight }
          : {
              x: FLOW_METRICS.groupPadding,
              y: cursor,
              width: width - FLOW_METRICS.groupPadding * 2,
              height
            }
        const floats = floating.has(component.id)
        const owner = floats ? cards.push(component) - 1 : card
        const rect = floats ? { ...row, x: 0, y: 0 } : row
        setRect(nodeIndex.get(component.id)!, owner, rect)
        placeComponentPorts(
          component,
          port => portSlots.has(port.id),
          (port, centerY) => place(port, owner, rect, rect.y + centerY)
        )
        if (!isCollapsed) cursor += height
      }
      if (section.group)
        setGroupRect(section.group.id, card, {
          x: 0,
          y: sectionTop,
          width,
          height: Math.max(0, cursor - sectionTop)
        })
    }
  }

  for (const node of graph.nodes) {
    const slot = nodeIndex.get(node.id)!
    if (rectCard[slot]! >= 0) continue
    const card = cards.push(node) - 1
    const rect = { x: 0, y: 0, ...flowNodeSize(node, graph) }
    setRect(slot, card, rect)
    placeCardPorts(
      graph,
      node,
      port => portSlots.has(port.id),
      (port, centerY) => place(port, card, rect, centerY)
    )
  }
  return {
    graph,
    floating,
    cards,
    groupCards,
    collapsed,
    groupSlots,
    rectCard,
    rects,
    portSlots,
    portCard: Int32Array.from(portCard),
    portOffsets: Float64Array.from(portOffsets),
    portSides
  }
}

/** Pins sit at the vertical center of the row that lists them. */
function placeCardPorts(
  graph: FlowGraph,
  node: FlowNode,
  placed: (port: FlowPort) => boolean,
  place: (port: FlowPort, centerY: number) => void
) {
  const top = FLOW_METRICS.headerHeight + FLOW_METRICS.bodyPadding
  flowNodeRows(graph, node).forEach((row, index) => {
    const centerY = top + index * FLOW_METRICS.rowHeight + FLOW_METRICS.rowHeight / 2
    if (row.kind === 'pins') {
      if (row.input) place(row.input, centerY)
      if (row.output) place(row.output, centerY)
    } else if (row.kind === 'step' && row.output) place(row.output, centerY)
  })
  // Group references are chips, not wires; keep their ports addressable at the header.
  for (const port of node.ports ?? []) {
    if (!placed(port)) place(port, FLOW_METRICS.headerHeight / 2)
  }
}

function placeComponentPorts(
  node: FlowNode,
  placed: (port: FlowPort) => boolean,
  place: (port: FlowPort, centerY: number) => void
) {
  const outputs = (node.ports ?? []).filter(
    port => port.direction === 'output' && !isFlowGroupPort(port)
  )
  outputs.forEach((port, index) => {
    place(
      port,
      FLOW_METRICS.componentRowHeight +
        index * FLOW_METRICS.componentPinHeight +
        FLOW_METRICS.componentPinHeight / 2
    )
  })
  for (const port of node.ports ?? []) {
    if (!placed(port)) place(port, FLOW_METRICS.componentRowHeight / 2)
  }
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const id of left) if (!right.has(id)) return false
  return true
}

/** The anatomy only depends on positions through which groups are collapsed. */
function anatomyFits(
  anatomy: FlowCanvasAnatomy,
  graph: FlowGraph,
  layout: LayoutPositions,
  floating: ReadonlySet<string>
): boolean {
  if (anatomy.graph !== graph || !sameIds(anatomy.floating, floating)) return false
  for (let card = 0; card < anatomy.groupCards; card++) {
    const collapsed = layout.groups[anatomy.cards[card]!.id]?.collapsed ? 1 : 0
    if (collapsed !== anatomy.collapsed[card]) return false
  }
  return true
}

function cardPositions(anatomy: FlowCanvasAnatomy, layout: LayoutPositions): Float64Array {
  const { cards, groupCards } = anatomy
  const positions = new Float64Array(cards.length * 2)
  for (let card = 0; card < cards.length; card++) {
    const item = cards[card]!
    const position = (card < groupCards ? layout.groups : layout.nodes)[item.id] ?? item
    positions[card * 2] = position.x
    positions[card * 2 + 1] = position.y
  }
  return positions
}

function placements<T>(
  slots: ReadonlyMap<string, number>,
  read: (slot: number) => T
): FlowPlacements<T> {
  return {
    size: slots.size,
    has: id => slots.has(id),
    get: id => {
      const slot = slots.get(id)
      return slot === undefined ? undefined : read(slot)
    },
    values: () => [...slots.values()].map(read).values()
  }
}

export function computeFlowCanvasGeometry(
  graph: FlowGraph,
  layout: LayoutPositions,
  options: FlowGeometryOptions = {}
): FlowCanvasGeometry {
  const { previous, floating = NO_FLOATING } = options
  const reusable = previous && anatomyFits(previous.anatomy, graph, layout, floating)
  const anatomy = reusable ? previous.anatomy : compileAnatomy(graph, layout, floating)
  const positions = cardPositions(anatomy, layout)
  if (reusable && positions.every((value, index) => value === previous.positions[index]))
    return previous
  return measuredGeometry(anatomy, positions)
}

/**
 * Apart from `computeFlowCanvasGeometry` so the readers close over nothing but
 * their own revision; next to `previous` they would keep every earlier one alive.
 */
function measuredGeometry(anatomy: FlowCanvasAnatomy, positions: Float64Array): FlowCanvasGeometry {
  const { rects, rectCard, portCard, portOffsets, portSides } = anatomy
  const rect = (slot: number): FlowRect => {
    const card = rectCard[slot]! * 2
    return {
      x: positions[card]! + rects[slot * 4]!,
      y: positions[card + 1]! + rects[slot * 4 + 1]!,
      width: rects[slot * 4 + 2]!,
      height: rects[slot * 4 + 3]!
    }
  }
  return {
    nodes: placements(flowGraphIndex(anatomy.graph).nodeIndex, rect),
    groups: placements(anatomy.groupSlots, rect),
    ports: placements(anatomy.portSlots, slot => {
      const card = portCard[slot]! * 2
      const x = positions[card]! + portOffsets[slot * 2]!
      const y = positions[card + 1]! + portOffsets[slot * 2 + 1]!
      return {
        side: portSides[slot]!,
        lane: { x, y: y - FLOW_METRICS.rowHeight / 2 },
        anchor: { x, y }
      }
    }),
    anatomy,
    positions
  }
}

type FlowCanvasMoves = {
  node: (id: string) => boolean
  /** Either end of the wire moved. */
  edge: (edge: FlowEdge) => boolean
}

/**
 * What moved between two revisions, or null when cards also changed shape and
 * everything has to be read again.
 */
export function flowCanvasMoves(
  previous: FlowCanvasGeometry,
  next: FlowCanvasGeometry
): FlowCanvasMoves | null {
  const { anatomy } = next
  if (previous.anatomy !== anatomy) return null
  const moved = new Uint8Array(anatomy.cards.length)
  for (let card = 0; card < moved.length; card++) {
    if (
      previous.positions[card * 2] !== next.positions[card * 2] ||
      previous.positions[card * 2 + 1] !== next.positions[card * 2 + 1]
    )
      moved[card] = 1
  }
  const { nodeIndex } = flowGraphIndex(anatomy.graph)
  const node = (id: string) => {
    const slot = nodeIndex.get(id)
    return slot !== undefined && moved[anatomy.rectCard[slot]!] === 1
  }
  const port = (id: string | undefined) => {
    const slot = id === undefined ? undefined : anatomy.portSlots.get(id)
    return slot !== undefined && moved[anatomy.portCard[slot]!] === 1
  }
  return {
    node,
    edge: edge => node(edge.from) || node(edge.to) || port(edge.fromPort) || port(edge.toPort)
  }
}

/** Connector endpoints, falling back to the card edges when a port is absent. */
export function flowEdgeEndpoints(
  geometry: FlowCanvasGeometry,
  edge: FlowEdge
): [FlowPoint, FlowPoint] | null {
  const from = geometry.nodes.get(edge.from)
  const to = geometry.nodes.get(edge.to)
  if (!from || !to) return null
  const start = (edge.fromPort && geometry.ports.get(edge.fromPort)?.anchor) || {
    x: from.x + from.width,
    y: from.y + from.height / 2
  }
  const end = (edge.toPort && geometry.ports.get(edge.toPort)?.anchor) || {
    x: to.x,
    y: to.y + to.height / 2
  }
  return [start, end]
}

function bendOf(start: FlowPoint, end: FlowPoint): number {
  const dx = end.x - start.x
  return dx >= 0
    ? Math.max(48, dx / 2)
    : Math.min(180, Math.max(72, -dx / 2 + Math.abs(end.y - start.y) / 4))
}

/** Horizontal cubic connector; backward links loop out instead of folding over cards. */
export function flowConnectorPath(start: FlowPoint, end: FlowPoint): string {
  const bend = bendOf(start, end)
  return `M ${start.x} ${start.y} C ${start.x + bend} ${start.y}, ${end.x - bend} ${end.y}, ${end.x} ${end.y}`
}

/** Point at parameter t on the connector produced by `flowConnectorPath`. */
export function flowConnectorPoint(start: FlowPoint, end: FlowPoint, t = 0.5): FlowPoint {
  const bend = bendOf(start, end)
  const p1 = { x: start.x + bend, y: start.y }
  const p2 = { x: end.x - bend, y: end.y }
  const u = 1 - t
  return {
    x: u * u * u * start.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * end.x,
    y: u * u * u * start.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * end.y
  }
}

export function flowRectsIntersect(a: FlowRect, b: FlowRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

export function flowBoundsOf(rects: Iterable<FlowRect>): FlowRect | null {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const rect of rects) {
    left = Math.min(left, rect.x)
    top = Math.min(top, rect.y)
    right = Math.max(right, rect.x + rect.width)
    bottom = Math.max(bottom, rect.y + rect.height)
  }
  return Number.isFinite(left)
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null
}
