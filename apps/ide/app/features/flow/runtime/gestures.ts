import type { Accessor } from '@solidjs/signals'
import type { FlowPanelLayout } from './runtime'
import type { FlowEditorWorkspaceProps } from './createFlowController'
import {
  type FlowLayout,
  type FlowGraph,
  type FlowCanvasGeometry,
  flowLayoutGroupPosition,
  flowLayoutNodePosition,
  flowRectsIntersect,
  type FlowLocalState,
  flowNodeAt,
  type FlowGroup,
  type FlowNode
} from '@salpland/editor-flow'
import type { FlowNodeView } from '../flowCanvasView'
import { snapFlowDelta, translateFlowSelection } from '@salpland/editor-flow'
import type { FlowQuickAddContext } from '../flowQuickAdd'
import type { FlowPendingPort } from './connections'

type FlowPoint = { x: number; y: number }
const DRAG_THRESHOLD = 4

export type FlowDrag = {
  nodeId: string
  x: number
  y: number
  origin: FlowPoint
  before: FlowLocalState
  startLayout: FlowLayout
  moved: boolean
}

export type Dependencies = {
  dragging: FlowDrag | null
  captureFlowLocalState: () => FlowLocalState
  closeTransientUi: () => void
  suppressNextNodeClick: boolean
  selectGroup: (group: FlowGroup) => void
  props: FlowEditorWorkspaceProps
  layout: FlowLayout
  connectingPort: FlowPendingPort | null
  selectNode: (node: FlowNode, additive?: boolean) => void
  selectedNodeIds: Set<string>
  selectedNodeId: string | null
  selectedGroupId: string | null
  emitState: () => void
  panelLayout: FlowPanelLayout
  panning: { x: number; y: number; viewportX: number; viewportY: number; moved: boolean } | null
  hoveredNodeId: string | null
  lastPointer: FlowPoint | null
  canvasPoint: (event: { clientX: number; clientY: number }) => FlowPoint
  connectionPointer: FlowPoint | null
  viewport: { x: number; y: number; scale: number }
  snapToGrid: boolean
  graph: Accessor<FlowGraph>
  markLayoutDirty: () => void
  marquee: { x: number; y: number; startX: number; startY: number } | null
  setViewport: (next: { x: number; y: number; scale: number }) => void
  geometry: Accessor<FlowCanvasGeometry>
  connectionGenerationValue: () => number
  connectionStart: FlowPoint | null
  clearConnectionSnapshot: (generation?: number) => void
  canvas: HTMLElement | null
  openQuickAddForConnection: (pending: FlowPendingPort, screen: FlowPoint) => void
  toWorld: (point: FlowPoint) => FlowPoint
  reparentSelected: (groupId: string, dragBefore?: FlowLocalState | undefined) => Promise<boolean>
  recordLocalFlowMutation: (before: FlowLocalState) => boolean
  nodeViews: Accessor<FlowNodeView[]>
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  selectedEdgeId: string | null
  clearSelection: () => void
  openQuickAdd: (
    screen?: FlowPoint | undefined,
    context?: FlowQuickAddContext,
    connection?: FlowPendingPort | undefined
  ) => void
}
export function createFlowGestures(deps: Dependencies) {
  function addWindowPointerListeners() {
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp, { once: true })
  }

  function removeWindowPointerListeners() {
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', onPointerUp)
  }

  function startDrag(event: PointerEvent, nodeId: string, origin: FlowPoint, component = false) {
    const before = deps.captureFlowLocalState()
    // A component sits in a group row between drags, regardless of its last drop position.
    // Keep the original layout for undo and translate from the visible row.
    const row = component && deps.geometry().nodes.get(nodeId)
    if (row) origin = { x: row.x, y: row.y }
    const startLayout = row
      ? { ...before.layout, nodes: { ...before.layout.nodes, [nodeId]: origin } }
      : before.layout
    deps.dragging = {
      nodeId,
      x: event.clientX,
      y: event.clientY,
      origin,
      before,
      startLayout,
      moved: false
    }
    addWindowPointerListeners()
  }

  function onGroupPointerDown(event: PointerEvent, group: FlowGroup) {
    event.stopPropagation()
    deps.closeTransientUi()
    deps.suppressNextNodeClick = false
    deps.selectGroup(group)
    if (group.visualOnly || deps.props.readonly || event.shiftKey || event.button !== 0) return
    startDrag(event, group.id, flowLayoutGroupPosition(deps.layout, group))
  }

  function onNodePointerDown(event: PointerEvent, node: FlowNode) {
    event.stopPropagation()
    if (
      deps.connectingPort ||
      (event.target instanceof Element && event.target.closest('[data-flow-port]'))
    ) {
      event.preventDefault()
      return
    }
    deps.closeTransientUi()
    deps.suppressNextNodeClick = false
    if (event.shiftKey || event.metaKey || event.ctrlKey) {
      deps.selectNode(node, true)
      // The following synthetic click belongs to this pointer gesture. Without
      // suppressing it the same node is toggled twice and multi-select appears
      // to do nothing.
      deps.suppressNextNodeClick = true
      return
    }
    // Preserve a multi-selection while dragging one of its members. A click
    // without movement still collapses to a single selection in onNodeClick.
    if (!deps.selectedNodeIds.has(node.id)) deps.selectNode(node)
    else {
      deps.selectedNodeId = node.id
      deps.selectedGroupId = node.groupId ?? (node.kind === 'group' ? node.id : null)
      deps.emitState()
    }
    if (deps.props.readonly || (event.button !== undefined && event.button !== 0)) return
    startDrag(event, node.id, flowLayoutNodePosition(deps.layout, node), node.kind === 'component')
  }

  function onNodeClick(event: MouseEvent, node: FlowNode) {
    if (deps.suppressNextNodeClick) {
      deps.suppressNextNodeClick = false
      return
    }
    if (event.shiftKey || event.metaKey || event.ctrlKey) {
      deps.selectNode(node, true)
      return
    }
    deps.selectNode(node)
  }

  function onNodeDoubleClick(node: FlowNode) {
    if (node.kind === 'group') return
    deps.selectNode(node)
    revealInspector()
  }

  function revealInspector() {
    deps.panelLayout.setOpen('inspector', true)
    deps.panelLayout.setCollapsed('inspector', false)
    deps.panelLayout.setActiveMobileTab('inspector')
    deps.emitState()
  }

  function onNodeHover(nodeId: string | null) {
    if (deps.dragging || deps.panning) return
    deps.hoveredNodeId = nodeId
  }

  function onPointerMove(event: PointerEvent) {
    deps.lastPointer = deps.canvasPoint(event)
    if (deps.connectingPort) {
      deps.connectionPointer = { x: event.clientX, y: event.clientY }
    } else if (deps.dragging) {
      const drag = deps.dragging
      if (
        !drag.moved &&
        Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= DRAG_THRESHOLD
      )
        return
      if (!drag.moved) deps.dragging = { ...drag, moved: true }
      deps.suppressNextNodeClick = true
      const raw = {
        x: (event.clientX - drag.x) / deps.viewport.scale,
        y: (event.clientY - drag.y) / deps.viewport.scale
      }
      const delta = deps.snapToGrid && !event.altKey ? snapFlowDelta(drag.origin, raw) : raw
      const selected = deps.selectedNodeIds.has(drag.nodeId)
        ? deps.selectedNodeIds
        : new Set([drag.nodeId])
      deps.layout = translateFlowSelection(drag.startLayout, deps.graph(), selected, delta)
      deps.markLayoutDirty()
    } else if (deps.marquee) {
      deps.marquee = { ...deps.marquee, x: event.clientX, y: event.clientY }
    } else if (deps.panning) {
      if (
        !deps.panning.moved &&
        Math.hypot(event.clientX - deps.panning.x, event.clientY - deps.panning.y) <= DRAG_THRESHOLD
      )
        return
      deps.panning = { ...deps.panning, moved: true }
      deps.setViewport({
        ...deps.viewport,
        x: deps.panning.viewportX + event.clientX - deps.panning.x,
        y: deps.panning.viewportY + event.clientY - deps.panning.y
      })
    }
  }

  function groupAt(
    world: FlowPoint,
    exclude?: (group: FlowGroup) => boolean
  ): FlowGroup | undefined {
    const groups = deps.geometry().groups
    // Prefer the innermost (last drawn) group when clusters overlap.
    return [...deps.graph().groups].reverse().find(group => {
      if (group.visualOnly || exclude?.(group)) return false
      const rect = groups.get(group.id)
      return (
        rect &&
        world.x >= rect.x &&
        world.x <= rect.x + rect.width &&
        world.y >= rect.y &&
        world.y <= rect.y + rect.height
      )
    })
  }

  function onPointerUp(event?: PointerEvent) {
    const pendingConnection = deps.connectingPort
    if (pendingConnection) {
      const generation = deps.connectionGenerationValue()
      const start = deps.connectionStart
      deps.connectingPort = null
      deps.connectionPointer = null
      deps.connectionStart = null
      // Missing a small target is cancellation, never a destructive disconnect.
      // Existing connections are removed explicitly through edge selection.
      deps.clearConnectionSnapshot(generation)
      // The connection pointer-up must never fall through into node dragging,
      // even if a browser delivered both gestures for the same pointer.
      deps.dragging = null
      deps.panning = null
      deps.marquee = null
      removeWindowPointerListeners()
      // A wire released on empty canvas offers to create a compatible target.
      const target = event?.target instanceof Element ? event.target : null
      const moved =
        start && event ? Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12 : false
      if (
        event &&
        moved &&
        target &&
        deps.canvas?.contains(target) &&
        !target.closest('[data-flow-node], [data-flow-port], .flow-canvas-toolbar')
      ) {
        deps.openQuickAddForConnection(pendingConnection, deps.canvasPoint(event))
      }
      return
    }
    const drag = deps.dragging
    let reparenting = false
    if (event && drag?.moved) {
      const node = flowNodeAt(deps.graph(), drag.nodeId)
      const target =
        node?.kind === 'component'
          ? groupAt(deps.toWorld(deps.canvasPoint(event)), group => group.id === node.groupId)
          : undefined
      if (target) {
        reparenting = true
        void deps.reparentSelected(target.id, drag.before).then(committed => {
          if (!committed) deps.recordLocalFlowMutation(drag.before)
        })
      }
    }
    if (deps.marquee && deps.canvas) {
      const box = deps.marquee
      const start = deps.toWorld(
        deps.canvasPoint({
          clientX: Math.min(box.startX, box.x),
          clientY: Math.min(box.startY, box.y)
        })
      )
      const end = deps.toWorld(
        deps.canvasPoint({
          clientX: Math.max(box.startX, box.x),
          clientY: Math.max(box.startY, box.y)
        })
      )
      const area = { x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y }
      const selected = new Set(deps.selectedNodeIds)
      for (const view of deps.nodeViews()) {
        if (view.node.kind !== 'group' && flowRectsIntersect(view, area)) selected.add(view.id)
      }
      deps.setSelection(selected, [...selected][0] ?? null)
      deps.emitState()
    }
    // A component row returns to its card unless it was dropped on another group.
    if (drag?.moved && !reparenting && flowNodeAt(deps.graph(), drag.nodeId)?.kind === 'component')
      deps.layout = drag.before.layout
    else if (drag && !reparenting) deps.recordLocalFlowMutation(drag.before)
    // A click on empty canvas (no pan) clears the selection.
    if (deps.panning && !deps.panning.moved && (deps.selectedNodeIds.size || deps.selectedEdgeId))
      deps.clearSelection()
    deps.dragging = null
    deps.panning = null
    deps.marquee = null
    removeWindowPointerListeners()
  }

  function onCanvasPointerDown(event: PointerEvent) {
    const target = event.target as HTMLElement
    if (target.closest('[data-flow-node], [data-flow-overlay]')) return
    if (event.button === 2) return
    deps.closeTransientUi()
    deps.selectedEdgeId = null
    deps.canvas?.focus({ preventScroll: true })
    if (event.shiftKey) {
      deps.marquee = {
        x: event.clientX,
        y: event.clientY,
        startX: event.clientX,
        startY: event.clientY
      }
      addWindowPointerListeners()
      return
    }
    deps.panning = {
      x: event.clientX,
      y: event.clientY,
      viewportX: deps.viewport.x,
      viewportY: deps.viewport.y,
      moved: false
    }
    addWindowPointerListeners()
  }

  function onCanvasDoubleClick(event: MouseEvent) {
    const target = event.target as HTMLElement
    if (
      target.closest('[data-flow-node], [data-flow-port], [data-flow-overlay], .flow-group-title')
    )
      return
    deps.openQuickAdd(deps.canvasPoint(event))
  }

  function onCanvasPointerTrack(event: PointerEvent) {
    deps.lastPointer = deps.canvasPoint(event)
  }
  return {
    addWindowPointerListeners,
    removeWindowPointerListeners,
    onGroupPointerDown,
    onNodePointerDown,
    onNodeClick,
    onNodeDoubleClick,
    revealInspector,
    onNodeHover,
    groupAt,
    onCanvasPointerDown,
    onCanvasDoubleClick,
    onCanvasPointerTrack
  }
}
