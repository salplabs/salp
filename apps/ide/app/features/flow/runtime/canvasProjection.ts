import { createMemo } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'

import {
  flowGroupReferences,
  flowGroupSections,
  type FlowLayout,
  type FlowGraph,
  type FlowGroup,
  type FlowGraphIndex,
  type FlowConnectionContext,
  type FlowCanvasGeometry,
  flowDescendants,
  flowOwningEvent,
  flowRectsIntersect,
  FLOW_PORT_LANE_WIDTH,
  normalizeFlowConnection,
  type FlowPort,
  type FlowRect,
  type FlowNode
} from '@salpland/editor-flow'
import type { FlowPendingPort } from './connections'
import { visibleFlowWorldRect } from '@salpland/editor-flow'
import { shallowEqual } from '~/utils/shallowEqual'
import type { FlowMinimapItem } from '../flowMinimap'
import {
  buildFlowEdgeViews,
  buildFlowNodeViews,
  compileFlowEdgeFaces,
  compileFlowNodeFaces,
  flowPinColor,
  flowSplitIdentifier,
  reuseFlowViews,
  stableFlowList,
  type FlowEdgeLayer,
  type FlowEdgeView,
  type FlowNodeLayer,
  type FlowNodeView
} from '../flowCanvasView'

type FlowPoint = { x: number; y: number }
const CULL_TILE = 400
const NO_COLLAPSED_NODES: Record<string, boolean> = {}
const ROOT_GROUP_LABEL = 'Root components'
export type Dependencies = {
  layout: Accessor<FlowLayout>
  graph: Accessor<FlowGraph>
  selectedNodeIds: Accessor<Set<string>>
  graphIndex: Accessor<FlowGraphIndex>
  connectingPort: Accessor<FlowPendingPort | null>
  portOf: (nodeId: string, portId: string) => { node: FlowNode; port: FlowPort } | undefined
  connectionContext: () => FlowConnectionContext
  geometry: Accessor<FlowCanvasGeometry>
  selectedNodeId: Accessor<string | null>
  hoveredNodeId: Accessor<string | null>
  selectedEdgeId: Accessor<string | null>
  canvasWidth: Accessor<number>
  canvasHeight: Accessor<number>
  viewport: Accessor<{ x: number; y: number; scale: number }>
  selectedGroupId: Accessor<string | null>
  canvas: Accessor<HTMLElement | null>
  marquee: Accessor<{ x: number; y: number; startX: number; startY: number } | null>
  connectionPointer: Accessor<FlowPoint | null>
}
export function createFlowCanvasProjection(deps: Dependencies) {
  const collapsedNodes = createMemo(() => deps.layout().collapsedNodes ?? NO_COLLAPSED_NODES)
  /** Stable while cards only move, so a drag does not recompute what is hidden. */
  const collapsedGroups = createMemo<FlowGroup[]>(previous =>
    stableFlowList(
      previous,
      deps.graph().groups.filter(group => deps.layout().groups[group.id]?.collapsed)
    )
  )
  const hiddenNodeIds = createMemo(() => {
    const hidden = new Set<string>()
    for (const group of collapsedGroups()) group.nodeIds.forEach(id => hidden.add(id))
    for (const [id, collapsed] of Object.entries(collapsedNodes())) {
      if (collapsed) flowDescendants(deps.graph(), id).forEach(node => hidden.add(node.id))
    }
    return hidden
  })

  /** Nodes one connection away from the selection; used for emphasis. */
  const relatedNodeIds = createMemo(() => {
    const related = new Set<string>()
    for (const id of deps.selectedNodeIds()) {
      for (const edge of deps.graphIndex().edgesByNode.get(id) ?? []) {
        if (edge.kind === 'contains') continue
        related.add(edge.from === id ? edge.to : edge.from)
      }
    }
    return related
  })

  const connectingSource = createMemo(() => {
    const port = deps.connectingPort()
    return port ? deps.portOf(port.nodeId, port.portId) : undefined
  })

  function isCompatibleTarget(node: FlowNode, port: FlowPort): boolean {
    const source = connectingSource()
    return Boolean(
      source &&
      normalizeFlowConnection(deps.connectionContext(), source.node, source.port, node, port)
    )
  }

  const nodeFaces = createMemo(() => compileFlowNodeFaces(deps.graph()))
  const nodeLayer = createMemo<FlowNodeLayer>(previous =>
    buildFlowNodeViews(
      {
        faces: nodeFaces(),
        geometry: deps.geometry(),
        hidden: hiddenNodeIds(),
        selected: deps.selectedNodeIds(),
        primaryId: deps.selectedNodeId(),
        related: relatedNodeIds(),
        collapsedNodes: collapsedNodes(),
        connectingPortId: deps.connectingPort()?.portId ?? null,
        isCompatible: isCompatibleTarget
      },
      previous
    )
  )
  const nodeViews = createMemo(() => nodeLayer().views)

  /**
   * Everything that belongs to the selection's story: its event chain, the
   * groups the chain changes and what triggers it. The rest of the canvas dims.
   */
  const focusChain = createMemo<ReadonlySet<string> | null>(() => {
    const id = deps.selectedNodeId()
    if (!id) return null
    const graph = deps.graph(),
      index = deps.graphIndex()
    const node = index.nodes.get(id)
    if (!node) return null
    const ids = new Set<string>([id])
    const addChain = (eventId: string) => {
      if (ids.has(`chain:${eventId}`)) return
      ids.add(`chain:${eventId}`)
      for (const member of [eventId, ...flowDescendants(graph, eventId).map(entry => entry.id)]) {
        ids.add(member)
        for (const edge of index.edgesByNode.get(member) ?? []) {
          if (
            edge.from === member &&
            (edge.connectionType === 'group-add' || edge.connectionType === 'group-remove')
          )
            ids.add(edge.to)
          if (edge.to === member && edge.kind === 'event') ids.add(edge.from)
        }
      }
    }
    const group = index.groups.get(id)
    if (group)
      for (const reference of flowGroupReferences(graph, group)) addChain(reference.eventId)
    else if (node.kind === 'component') {
      if (node.groupId) ids.add(node.groupId)
      for (const edge of index.edgesByNode.get(id) ?? [])
        if (edge.from === id && edge.kind === 'event') addChain(edge.to)
    } else {
      const event = flowOwningEvent(graph, id)
      if (event) addChain(event.id)
    }
    // Component rows light up with their card.
    for (const member of [...ids]) {
      const owner = index.nodes.get(member)
      if (owner?.kind === 'component' && owner.groupId) ids.add(owner.groupId)
    }
    return ids
  })

  const edgeFocus = createMemo(() => {
    const chain = focusChain()
    if (chain) return new Set(chain)
    const focus = new Set(deps.selectedNodeIds())
    const hovered = deps.hoveredNodeId()
    if (hovered) focus.add(hovered)
    return focus
  })
  const edgeFaces = createMemo(() => compileFlowEdgeFaces(deps.graph()))
  const edgeLayer = createMemo<FlowEdgeLayer>(previous =>
    buildFlowEdgeViews(
      {
        graph: deps.graph(),
        faces: edgeFaces(),
        geometry: deps.geometry(),
        hidden: hiddenNodeIds(),
        selectedEdgeId: deps.selectedEdgeId(),
        focus: edgeFocus()
      },
      previous
    )
  )
  const edgeViews = createMemo(() => edgeLayer().views)

  const flowRectContains = (outer: FlowRect, inner: FlowRect) =>
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  /**
   * World area that is rendered: the view padded by half a canvas and snapped
   * outward to tiles. It is kept while the view stays inside it, so panning
   * and zooming only mount or unmount cards after moving half a canvas.
   */
  const renderArea = createMemo<FlowRect | null>(previous => {
    if (!deps.canvasWidth() || !deps.canvasHeight()) return null
    const canvas = { width: deps.canvasWidth(), height: deps.canvasHeight() }
    const view = visibleFlowWorldRect(deps.viewport(), canvas)
    // After zooming far in, drop the large area so detail cards are culled again.
    if (
      previous &&
      flowRectContains(previous, view) &&
      previous.width * previous.height <= view.width * view.height * 9
    )
      return previous
    const visible = visibleFlowWorldRect(
      deps.viewport(),
      canvas,
      Math.max(160, Math.max(canvas.width, canvas.height) / 2)
    )
    const left = Math.floor(visible.x / CULL_TILE) * CULL_TILE
    const top = Math.floor(visible.y / CULL_TILE) * CULL_TILE
    const area = {
      x: left,
      y: top,
      width: Math.ceil((visible.x + visible.width - left) / CULL_TILE) * CULL_TILE,
      height: Math.ceil((visible.y + visible.height - top) / CULL_TILE) * CULL_TILE
    }
    // Keep culling subscribers asleep until a snapped boundary actually changes.
    if (
      previous &&
      previous.x === area.x &&
      previous.y === area.y &&
      previous.width === area.width &&
      previous.height === area.height
    )
      return previous
    return area
  })
  const renderedNodeViews = createMemo<FlowNodeView[]>(previous => {
    const area = renderArea()
    const views = area
      ? // Component rows are laid out inside their card, so culling one would collapse the card.
        nodeViews().filter(
          view =>
            view.node.kind === 'component' ||
            view.selected ||
            view.ports.some(port => port.state === 'connecting') ||
            flowRectsIntersect(
              {
                x: view.x - FLOW_PORT_LANE_WIDTH,
                y: view.y,
                width: view.width + FLOW_PORT_LANE_WIDTH * 2,
                height: view.height
              },
              area
            )
        )
      : nodeViews()
    return stableFlowList(previous, views)
  })
  const renderedEdgeViews = createMemo<FlowEdgeView[]>(previous => {
    const area = renderArea()
    const views = area
      ? edgeViews().filter(view => view.selected || flowRectsIntersect(view.bounds, area))
      : edgeViews()
    return stableFlowList(previous, views)
  })
  const visibleNodeCount = createMemo(
    () => nodeViews().filter(view => view.node.kind !== 'group').length
  )

  /** Group cards with their component rows in display order; visual categories become sections. */
  const groupFaces = createMemo(() =>
    deps
      .graph()
      .groups.filter(group => !group.visualOnly)
      .map(group => {
        const root = group.label === ROOT_GROUP_LABEL
        const sections = flowGroupSections(deps.graph(), group)
        return {
          id: group.id,
          group,
          ...(root
            ? { name: 'Components' }
            : flowSplitIdentifier(group.label.replace(/^Group · /, ''))),
          kind: root
            ? ('root' as const)
            : group.id.endsWith(':components')
              ? ('permutation' as const)
              : ('group' as const),
          count: sections.reduce((total, section) => total + section.components.length, 0),
          references: flowGroupReferences(deps.graph(), group).map(reference => ({
            ...reference,
            ...flowSplitIdentifier(reference.event)
          })),
          sections: sections.map(section => ({
            key: section.group?.id ?? group.id,
            label: section.group?.label,
            componentIds: section.components.map(node => node.id)
          })),
          editable: !root && !group.id.endsWith(':components')
        }
      })
  )
  type FlowGroupView = ReturnType<typeof groupFaces>[number] & {
    rect: FlowRect
    collapsed: boolean
    selected: boolean
  }
  const sameGroupView = (left: FlowGroupView, right: FlowGroupView) =>
    shallowEqual(left, right, 'rect') && shallowEqual(left.rect, right.rect)
  const groupViews = createMemo<FlowGroupView[]>(previous =>
    reuseFlowViews(
      previous,
      groupFaces().map(face => ({
        ...face,
        rect: deps.geometry().groups.get(face.id)!,
        collapsed: collapsedGroups().includes(face.group),
        selected: deps.selectedGroupId() === face.id
      })),
      sameGroupView
    )
  )

  const minimapItems = createMemo<FlowMinimapItem[]>(previous =>
    reuseFlowViews(
      previous,
      [
        ...groupViews().map(({ group, rect, selected }) => ({
          id: `group:${group.id}`,
          ...rect,
          color: '#8b5cf6',
          kind: 'group' as const,
          selected
        })),
        ...nodeViews()
          .filter(view => view.node.kind !== 'group')
          .map(view => ({
            id: view.id,
            x: view.x,
            y: view.y,
            width: view.width,
            height: view.height,
            color: view.node.color,
            kind: 'node' as const,
            selected: view.selected
          }))
      ],
      shallowEqual
    )
  )

  /** Canvas-relative screen point → world point. */
  function toWorld(point: FlowPoint): FlowPoint {
    return {
      x: (point.x - deps.viewport().x) / deps.viewport().scale,
      y: (point.y - deps.viewport().y) / deps.viewport().scale
    }
  }

  function canvasPoint(event: { clientX: number; clientY: number }): FlowPoint {
    const rect = deps.canvas()?.getBoundingClientRect()
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) }
  }

  function canvasSize() {
    const rect = deps.canvas()?.getBoundingClientRect()
    return {
      width: rect?.width || deps.canvasWidth() || 900,
      height: rect?.height || deps.canvasHeight() || 600
    }
  }

  function canvasCenter(): FlowPoint {
    const size = canvasSize()
    return { x: size.width / 2, y: size.height / 2 }
  }

  const zoomTier = createMemo(() =>
    deps.viewport().scale < 0.3 ? 'far' : deps.viewport().scale < 0.6 ? 'overview' : 'detail'
  )

  const marqueeStyle = createMemo(() => {
    const box = deps.marquee()
    if (!box) return null
    const rect = deps.canvas()?.getBoundingClientRect()
    return {
      left: `${Math.min(box.startX, box.x) - (rect?.left ?? 0)}px`,
      top: `${Math.min(box.startY, box.y) - (rect?.top ?? 0)}px`,
      width: `${Math.abs(box.x - box.startX)}px`,
      height: `${Math.abs(box.y - box.startY)}px`
    }
  })

  const connectionPreviewPath = createMemo(() => {
    const source = connectingSource()
    const pointer = deps.connectionPointer()
    const anchor = source ? deps.geometry().ports.get(source.port.id)?.anchor : undefined
    if (!anchor || !pointer) return ''
    const end = toWorld(canvasPoint({ clientX: pointer.x, clientY: pointer.y }))
    const forward = source!.port.direction === 'output'
    const bend = Math.max(40, Math.abs(end.x - anchor.x) / 2) * (forward ? 1 : -1)
    return `M ${anchor.x} ${anchor.y} C ${anchor.x + bend} ${anchor.y}, ${end.x - bend} ${end.y}, ${end.x} ${end.y}`
  })
  const connectingColor = createMemo(() => {
    const port = connectingSource()?.port
    return port ? flowPinColor(port) : '#a78bfa'
  })
  const connectingDescription = createMemo(() => {
    const source = connectingSource()
    return source
      ? `${source.node.kind === 'event' ? source.node.summary : source.node.label} · ${source.port.label}`
      : 'selected port'
  })
  return {
    focusChain,
    collapsedNodes,
    hiddenNodeIds,
    nodeViews,
    edgeViews,
    renderedNodeViews,
    renderedEdgeViews,
    visibleNodeCount,
    groupViews,
    minimapItems,
    toWorld,
    canvasPoint,
    canvasSize,
    canvasCenter,
    zoomTier,
    marqueeStyle,
    connectionPreviewPath,
    connectingColor,
    connectingDescription
  }
}
