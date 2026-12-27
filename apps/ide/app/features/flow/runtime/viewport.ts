import type { Accessor } from '@solidjs/signals'

import {
  type FlowCanvasGeometry,
  type FlowGraph,
  type FlowLayout,
  type FlowGraphIndex,
  type FlowDraftNode,
  flowAncestors,
  flowBoundsOf,
  flowLayoutGroupPosition,
  FLOW_PORT_HITBOX_PADDING,
  FLOW_PORT_LEFT_FIT_MARGIN,
  type FlowRect,
  isFlowResponseNode,
  type FlowLocalState,
  type FlowGroup,
  type FlowNode,
  defaultFlowLayout
} from '@salpland/editor-flow'
import type { FlowEditorWorkspaceProps } from './createFlowController'
import { cloneFlowDraftNodes } from '../flowLayoutReconcile'
import {
  fitFlowViewport,
  panFlowViewport,
  zoomFlowViewport,
  zoomFlowViewportTo
} from '@salpland/editor-flow'
import { alignFlowNodes, translateFlowSelection, type FlowAlignMode } from '@salpland/editor-flow'

type FlowPoint = { x: number; y: number }

export type Dependencies = {
  geometry: Accessor<FlowCanvasGeometry>
  viewport: { x: number; y: number; scale: number }
  canvasSize: () => { width: number; height: number }
  markLayoutDirty: () => void
  graph: Accessor<FlowGraph>
  hiddenNodeIds: Accessor<Set<string>>
  selectedNodeIds: Set<string>
  setViewport: (next: { x: number; y: number; scale: number }) => void
  canvasCenter: () => FlowPoint
  canvas: HTMLElement | null
  canvasPoint: (event: { clientX: number; clientY: number }) => FlowPoint
  captureFlowLocalState: () => FlowLocalState
  layout: FlowLayout
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  recordLocalFlowMutation: (before: FlowLocalState) => boolean
  collapsedNodes: Accessor<Record<string, boolean>>
  localGesture: (change: () => void) => void
  graphIndex: Accessor<FlowGraphIndex>
  layoutRecoveryApproved: boolean
  layoutError: string | null
  draftNodes: FlowDraftNode[]
  layoutInitialized: boolean
  selectedNode: Accessor<FlowNode | undefined>
  selectedGroupId: string | null
  props: FlowEditorWorkspaceProps
  alignableSelection: Accessor<string[]>
  snapToGrid: boolean
  emitState: () => void
  minimapVisible: boolean
}
export function createFlowViewport(deps: Dependencies) {
  function nodeBounds(id: string): FlowRect | undefined {
    const rect = deps.geometry().groups.get(id) ?? deps.geometry().nodes.get(id)
    if (!rect) return undefined
    // Port labels are transient controls, not graph content. Include only a
    // small dot clearance so left-side inputs do not land underneath the panel
    // splitter after fit-to-view.
    return {
      x: rect.x - FLOW_PORT_LEFT_FIT_MARGIN,
      y: rect.y - FLOW_PORT_HITBOX_PADDING,
      width: rect.width + FLOW_PORT_LEFT_FIT_MARGIN,
      height: rect.height + FLOW_PORT_HITBOX_PADDING
    }
  }

  function fitBounds(bounds: FlowRect | null, markDirty: boolean, padding: number) {
    if (!bounds) return
    deps.viewport = fitFlowViewport(bounds, deps.canvasSize(), padding)
    if (markDirty) deps.markLayoutDirty()
  }

  function fitView(markDirty = true) {
    const ids = [
      ...deps
        .graph()
        .nodes.filter(node => !deps.hiddenNodeIds().has(node.id))
        .map(node => node.id),
      ...deps.graph().groups.map(group => group.id)
    ]
    fitBounds(flowBoundsOf(ids.flatMap(id => nodeBounds(id) ?? [])), markDirty, 40)
  }

  function fitSelection(markDirty = true) {
    const bounds = flowBoundsOf([...deps.selectedNodeIds].flatMap(id => nodeBounds(id) ?? []))
    if (!bounds) return fitView(markDirty)
    fitBounds(bounds, markDirty, 50)
  }

  function zoomBy(direction: 1 | -1) {
    deps.setViewport(
      zoomFlowViewportTo(
        deps.viewport,
        deps.viewport.scale * (direction > 0 ? 1.2 : 1 / 1.2),
        deps.canvasCenter()
      )
    )
  }

  function resetZoom() {
    deps.setViewport(zoomFlowViewportTo(deps.viewport, 1, deps.canvasCenter()))
  }

  function navigateFromMinimap(point: FlowPoint) {
    const size = deps.canvasSize()
    deps.setViewport({
      ...deps.viewport,
      x: size.width / 2 - point.x * deps.viewport.scale,
      y: size.height / 2 - point.y * deps.viewport.scale
    })
  }

  function onCanvasWheel(event: WheelEvent) {
    event.preventDefault()
    if (!deps.canvas) return
    if (event.metaKey || event.ctrlKey)
      deps.setViewport(zoomFlowViewport(deps.viewport, event.deltaY, deps.canvasPoint(event)))
    else
      deps.setViewport(
        panFlowViewport(
          deps.viewport,
          event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX,
          event.shiftKey && !event.deltaX ? 0 : event.deltaY
        )
      )
  }

  function relayout() {
    const before = deps.captureFlowLocalState()
    const generated = defaultFlowLayout(deps.graph())
    const selected = deps.selectedNodeIds
    const selectedGroupIds = new Set(
      deps
        .graph()
        .groups.filter(group => selected.has(group.id))
        .map(group => group.id)
    )
    const scope = selected.size
      ? new Set(
          deps
            .graph()
            .nodes.filter(
              node =>
                selected.has(node.id) ||
                (node.groupId && selectedGroupIds.has(node.groupId)) ||
                flowAncestors(deps.graph(), node.id).some(ancestor => selected.has(ancestor.id))
            )
            .map(node => node.id)
        )
      : null
    const nodes = { ...deps.layout.nodes }
    const groups = { ...deps.layout.groups }
    for (const [id, position] of Object.entries(generated.nodes))
      if (!scope || scope.has(id)) nodes[id] = position
    for (const [id, position] of Object.entries(generated.groups))
      if (!scope || selectedGroupIds.has(id)) groups[id] = position
    deps.layout = { ...deps.layout, nodes, groups }
    deps.markLayoutDirty()
    void deps.nextTick(() => {
      if (selected.size) fitSelection(false)
      else fitView(false)
      deps.recordLocalFlowMutation(before)
    })
  }

  function isCollapsed(target: FlowNode | FlowGroup) {
    return 'nodeIds' in target
      ? Boolean(deps.layout.groups[target.id]?.collapsed)
      : Boolean(deps.collapsedNodes()[target.id])
  }

  function toggleCollapsed(target: FlowNode | FlowGroup) {
    deps.localGesture(() => {
      if ('nodeIds' in target) {
        deps.layout = {
          ...deps.layout,
          groups: {
            ...deps.layout.groups,
            [target.id]: {
              ...flowLayoutGroupPosition(deps.layout, target),
              collapsed: !isCollapsed(target)
            }
          }
        }
      } else {
        deps.layout = {
          ...deps.layout,
          collapsedNodes: { ...deps.collapsedNodes(), [target.id]: !isCollapsed(target) }
        }
      }
    })
  }

  function toggleGroupCollapsed(groupId: string) {
    const group = deps.graphIndex().groups.get(groupId)
    if (group) toggleCollapsed(group)
  }

  function expandAll() {
    deps.localGesture(() => {
      const groups = Object.fromEntries(
        deps
          .graph()
          .groups.map(group => [
            group.id,
            { ...flowLayoutGroupPosition(deps.layout, group), collapsed: false }
          ])
      )
      deps.layout = { ...deps.layout, groups, collapsedNodes: {} }
    })
  }

  function resetLayout() {
    const before = deps.captureFlowLocalState()
    deps.layoutRecoveryApproved = Boolean(deps.layoutError)
    deps.layout = {
      ...defaultFlowLayout(deps.graph()),
      draftNodes: cloneFlowDraftNodes(deps.draftNodes)
    }
    deps.viewport = { ...deps.layout.viewport }
    deps.layoutError = null
    deps.layoutInitialized = true
    deps.markLayoutDirty()
    void deps.nextTick(() => {
      fitView(false)
      deps.recordLocalFlowMutation(before)
    })
  }

  function canToggleSelectionCollapsed(): boolean {
    const node = deps.selectedNode()
    return Boolean(
      node && (node.kind === 'group' || node.kind === 'event' || isFlowResponseNode(node))
    )
  }

  function toggleSelectionCollapsed() {
    const node = deps.selectedNode()
    if (node?.kind === 'group') toggleGroupCollapsed(node.id)
    else if (node) toggleCollapsed(node)
    else if (deps.selectedGroupId) toggleGroupCollapsed(deps.selectedGroupId)
  }

  function nudgeSelection(x: number, y: number) {
    if (deps.props.readonly || deps.selectedNodeIds.size === 0) return
    const next = translateFlowSelection(deps.layout, deps.graph(), deps.selectedNodeIds, { x, y })
    if (next === deps.layout) return
    deps.localGesture(() => {
      deps.layout = next
    })
  }

  function alignSelection(mode: FlowAlignMode) {
    if (deps.props.readonly) return
    const next = alignFlowNodes(deps.layout, deps.geometry().nodes, deps.alignableSelection(), mode)
    if (next === deps.layout) return
    deps.localGesture(() => {
      deps.layout = next
    })
  }

  function toggleSnapToGrid() {
    deps.snapToGrid = !deps.snapToGrid
    deps.emitState()
  }

  function toggleMinimap() {
    deps.minimapVisible = !deps.minimapVisible
    deps.emitState()
  }
  return {
    fitView,
    fitSelection,
    zoomBy,
    resetZoom,
    navigateFromMinimap,
    onCanvasWheel,
    relayout,
    isCollapsed,
    toggleCollapsed,
    toggleGroupCollapsed,
    expandAll,
    resetLayout,
    canToggleSelectionCollapsed,
    toggleSelectionCollapsed,
    nudgeSelection,
    alignSelection,
    toggleSnapToGrid,
    toggleMinimap
  }
}
