import type { Accessor } from '@solidjs/signals'

import {
  type FlowGraph,
  type FlowLayout,
  flowNodeAt,
  type FlowEdge,
  type FlowGroup,
  type FlowNode
} from '@salpland/editor-flow'
import { type FlowNodeView, isFlowEditableEdge } from '../flowCanvasView'
import { revealFlowNode } from '../flowLayoutReconcile'
import { updateFlowSelection } from '@salpland/editor-flow'

export type Dependencies = {
  selectedNodeIds: Set<string>
  selectedNodeId: string | null
  disconnectingPortId: string | null
  selectedEdgeId: string | null
  graph: Accessor<FlowGraph>
  selectedGroupId: string | null
  emitState: () => void
  receiverSelectedEdgeId: string | null
  nodeViews: Accessor<FlowNodeView[]>
  selectedNode: Accessor<FlowNode | undefined>
  layout: FlowLayout
  markLayoutDirty: () => void
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  fitSelection: (markDirty?: boolean) => void
}
export function createFlowSelection(deps: Dependencies) {
  function setSelection(ids: Iterable<string>, primaryId?: string | null) {
    const next = new Set(ids)
    deps.selectedNodeIds = next
    deps.selectedNodeId = primaryId !== undefined ? primaryId : ([...next].at(-1) ?? null)
  }

  function selectNode(node: FlowNode, additive = false) {
    deps.disconnectingPortId = null
    deps.selectedEdgeId = null
    const selection = updateFlowSelection(deps.selectedNodeIds, node.id, additive)
    deps.selectedNodeIds = selection.ids
    deps.selectedNodeId = selection.primaryId
    const primary = selection.primaryId ? flowNodeAt(deps.graph(), selection.primaryId) : undefined
    deps.selectedGroupId = primary?.groupId ?? (primary?.kind === 'group' ? primary.id : null)
    deps.emitState()
  }

  function selectNodeById(nodeId: string) {
    const node = flowNodeAt(deps.graph(), nodeId)
    if (node) selectNode(node)
  }

  function selectEdge(edge: FlowEdge) {
    if (!isFlowEditableEdge(edge)) return
    deps.selectedEdgeId = edge.id
    deps.receiverSelectedEdgeId = null
    deps.selectedNodeIds = new Set()
    deps.selectedNodeId = null
    deps.selectedGroupId = null
    deps.emitState()
  }

  function selectEdgeById(edgeId: string) {
    const edge = deps.graph().edges.find(candidate => candidate.id === edgeId)
    if (edge) selectEdge(edge)
  }

  function selectGroup(group: FlowGroup) {
    const node = flowNodeAt(deps.graph(), group.id)
    if (node) {
      selectNode(node)
      return
    }
    deps.selectedEdgeId = null
    setSelection([group.id], group.id)
    deps.selectedGroupId = group.id
    deps.emitState()
  }

  function selectAllNodes() {
    deps.selectedEdgeId = null
    const ids = deps.nodeViews().map(view => view.id)
    setSelection(ids, ids[0] ?? null)
    deps.selectedGroupId = deps.selectedNode()?.groupId ?? null
    deps.emitState()
  }

  function clearSelection() {
    deps.selectedEdgeId = null
    setSelection([], null)
    deps.selectedGroupId = null
    deps.emitState()
  }

  function focusLibraryNode(node: FlowNode) {
    selectNode(node)
    // Library entries can point into collapsed groups or collapsed response
    // trees. Reveal the complete ancestor chain before centering the entry.
    const revealed = revealFlowNode(deps.graph(), deps.layout, node.id)
    if (revealed) {
      deps.layout = revealed
      deps.markLayoutDirty()
    }
    void deps.nextTick(() => deps.fitSelection(false))
  }
  return {
    setSelection,
    selectNode,
    selectNodeById,
    selectEdge,
    selectEdgeById,
    selectGroup,
    selectAllNodes,
    clearSelection,
    focusLibraryNode
  }
}
