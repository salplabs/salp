import type { Accessor } from '@solidjs/signals'
import {
  flowGraphIndex,
  type FlowCanvasGeometry,
  type FlowDraftNode,
  type FlowGraph,
  type FlowGroup,
  type FlowLocalState,
  type FlowNode
} from '@salpland/editor-flow'
import { lastPointerSegmentOf } from '@salpland/json-source'
import type { FormEdit } from '@salpland/editor-json-form'
import {
  appendFlowEventGroupReference,
  changeFlowGroupReferenceOperation,
  removeFlowGroupReference,
  setFlowEdgeWeight
} from '../flowSourceEdit'
import { applyFlowDraftEdit } from '../flowDraftEdit'
import type { DocumentResource } from '~/workbench/resources/editorResources'

type FlowPoint = { x: number; y: number }
type SourceEdit = string | ((source: string) => string | null)

type FlowCanvasEditDependencies = {
  props: { readonly?: boolean; sourceResource?: DocumentResource<unknown> }
  queryGraph: () => FlowGraph
  geometry: Accessor<FlowCanvasGeometry>
  commitSource: (edit: SourceEdit, before?: FlowLocalState) => Promise<boolean>
  editComponentProperty: (pointer: string, value: unknown) => Promise<void>
  draftForNode: (node: FlowNode | undefined) => FlowDraftNode | undefined
  updateDraft: (draft: FlowDraftNode | undefined, next: FlowDraftNode | null) => boolean
  selectGroup: (group: FlowGroup) => void
  canvasSize: () => { width: number; height: number }
  viewport: () => { x: number; y: number; scale: number }
  setViewport: (viewport: { x: number; y: number; scale: number }) => void
  openQuickAdd: (screen: FlowPoint, context: 'component') => void
  openQuickAddForConnection: (
    pending: { nodeId: string; portId: string },
    screen: FlowPoint
  ) => void
  selectedNodeId: () => string | null
  selectNodeById: (id: string) => void
  hiddenNodeIds: () => ReadonlySet<string>
}

type FlowNavigationDirection = 'left' | 'right' | 'up' | 'down'

/**
 * Edits made directly on canvas cards: group chips, branch weights and inline
 * fields. Each is one source transaction, so undo restores exactly one change.
 */
export function createFlowCanvasEdits(deps: FlowCanvasEditDependencies) {
  const writable = () => !deps.props.readonly && Boolean(deps.props.sourceResource)
  const edgeAt = (edgeId: string) => deps.queryGraph().edges.find(edge => edge.id === edgeId)
  const groupNameOf = (groupId: string) => {
    const group = flowGraphIndex(deps.queryGraph()).groups.get(groupId)
    return group && !group.visualOnly ? lastPointerSegmentOf(group.pointer) : null
  }

  /** Add or remove a group from an event or step: `{ add: { component_groups: [...] } }`. */
  async function addGroupChange(
    ownerPointer: string,
    groupId: string,
    operation: 'add' | 'remove'
  ) {
    const name = groupNameOf(groupId)
    if (!writable() || !name) return false
    return deps.commitSource(source =>
      appendFlowEventGroupReference(source, ownerPointer, name, operation)
    )
  }

  async function removeGroupChip(edgeId: string) {
    const edge = edgeAt(edgeId)
    const name = edge ? groupNameOf(edge.to) : null
    if (!writable() || !edge?.sourcePointer || !name) return false
    return deps.commitSource(source => removeFlowGroupReference(source, edge.sourcePointer!, name))
  }

  async function toggleGroupChip(edgeId: string) {
    const edge = edgeAt(edgeId)
    const name = edge ? groupNameOf(edge.to) : null
    if (!writable() || !edge?.sourcePointer || !name) return false
    const next = edge.connectionType === 'group-add' ? 'remove' : 'add'
    return deps.commitSource(source =>
      changeFlowGroupReferenceOperation(source, edge.sourcePointer!, name, next)
    )
  }

  async function setStepWeight(stepPointer: string, weight: number) {
    if (!writable() || !Number.isFinite(weight) || weight < 0) return false
    return deps.commitSource(source => setFlowEdgeWeight(source, stepPointer, weight))
  }

  /** Inline field edit; drafts change locally, source nodes through one transaction. */
  async function editNodeField(nodeId: string, pointer: string, value: unknown) {
    if (deps.props.readonly) return
    const node = flowGraphIndex(deps.queryGraph()).nodes.get(nodeId)
    const draft = deps.draftForNode(node)
    if (draft) {
      const edit: FormEdit = { kind: 'set', pointer, value }
      deps.updateDraft(draft, applyFlowDraftEdit(draft, edit))
      return
    }
    await deps.editComponentProperty(pointer, value)
  }

  /** Select a group and bring it to the middle of the canvas at the current zoom. */
  function revealGroup(groupId: string) {
    const group = flowGraphIndex(deps.queryGraph()).groups.get(groupId)
    const rect = group ? deps.geometry().groups.get(group.id) : undefined
    if (!group || !rect) return
    deps.selectGroup(group)
    const size = deps.canvasSize()
    const { scale } = deps.viewport()
    const center: FlowPoint = {
      x: rect.x + rect.width / 2,
      y: rect.y + Math.min(rect.height, size.height / scale) / 2
    }
    deps.setViewport({
      scale,
      x: size.width / 2 - center.x * scale,
      y: size.height / 2 - center.y * scale
    })
  }

  const toScreen = (point: FlowPoint): FlowPoint => {
    const { x, y, scale } = deps.viewport()
    return { x: point.x * scale + x, y: point.y * scale + y }
  }

  /** Search the component catalog and add the result to this group's card. */
  function addComponentToGroup(groupId: string) {
    if (deps.props.readonly) return
    const rect = deps.geometry().groups.get(groupId)
    if (!rect) return
    // Quick add places components into the card under its world point.
    deps.openQuickAdd(
      toScreen({ x: rect.x + rect.width / 2, y: rect.y + Math.min(rect.height - 8, 56) }),
      'component'
    )
  }

  /** Search responses and conditions and wire the result to this node's response output. */
  function addResponseTo(nodeId: string) {
    if (deps.props.readonly) return
    const node = flowGraphIndex(deps.queryGraph()).nodes.get(nodeId)
    const port = node?.ports?.find(
      candidate =>
        candidate.direction === 'output' &&
        candidate.connectionType === 'response' &&
        candidate.kind !== 'filter'
    )
    const anchor = port ? deps.geometry().ports.get(port.id)?.anchor : undefined
    if (!node || !port || !anchor) return
    deps.openQuickAddForConnection(
      { nodeId, portId: port.id },
      toScreen({ x: anchor.x + 24, y: anchor.y })
    )
  }

  /**
   * Move the selection to the nearest card in a direction. Left and right
   * prefer cards wired to the selection, so arrows walk along a chain.
   */
  function navigate(direction: FlowNavigationDirection) {
    const graph = deps.queryGraph(),
      index = flowGraphIndex(graph),
      geometry = deps.geometry()
    const hidden = deps.hiddenNodeIds()
    const candidates = graph.nodes.filter(
      node =>
        !hidden.has(node.id) &&
        geometry.nodes.has(node.id) &&
        !index.groups.get(node.id)?.visualOnly
    )
    const current = deps.selectedNodeId()
    const from = current ? geometry.nodes.get(current) : undefined
    if (!current || !from) {
      const first = candidates.find(node => node.kind === 'event') ?? candidates[0]
      if (first) select(first.id)
      return
    }
    const center = (rect: { x: number; y: number; width: number; height: number }) => ({
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2
    })
    const origin = center(from)
    const horizontal = direction === 'left' || direction === 'right'
    const sign = direction === 'right' || direction === 'down' ? 1 : -1
    const wired = new Set(
      (index.edgesByNode.get(current) ?? [])
        .filter(edge => edge.kind !== 'contains')
        .map(edge => (edge.from === current ? edge.to : edge.from))
    )
    const scored = candidates.flatMap(node => {
      if (node.id === current) return []
      const target = center(geometry.nodes.get(node.id)!)
      const primary = (horizontal ? target.x - origin.x : target.y - origin.y) * sign
      const secondary = Math.abs(horizontal ? target.y - origin.y : target.x - origin.x)
      if (primary <= 1 || secondary > primary * 3 + 40) return []
      return [{ id: node.id, score: primary + secondary * 2, wired: wired.has(node.id) }]
    })
    const pool =
      horizontal && scored.some(entry => entry.wired) ? scored.filter(entry => entry.wired) : scored
    const best = pool.sort((a, b) => a.score - b.score)[0]
    if (best) select(best.id)
  }

  /** Select a card and pan only if it is not already visible. */
  function select(id: string) {
    deps.selectNodeById(id)
    const rect = deps.geometry().nodes.get(id)
    if (!rect) return
    const size = deps.canvasSize(),
      { x, y, scale } = deps.viewport()
    const left = rect.x * scale + x,
      top = rect.y * scale + y
    const visible =
      left >= 0 &&
      top >= 0 &&
      left + rect.width * scale <= size.width &&
      top + Math.min(rect.height, 200) * scale <= size.height
    if (!visible)
      deps.setViewport({
        scale,
        x: size.width / 2 - (rect.x + rect.width / 2) * scale,
        y: size.height / 2 - (rect.y + Math.min(rect.height, 200) / 2) * scale
      })
  }

  return {
    addGroupChange,
    removeGroupChip,
    toggleGroupChip,
    setStepWeight,
    editNodeField,
    revealGroup,
    addComponentToGroup,
    addResponseTo,
    navigate
  }
}
