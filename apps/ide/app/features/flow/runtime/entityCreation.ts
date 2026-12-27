import type { Accessor } from '@solidjs/signals'

import {
  type FlowGraphIndex,
  type FlowCanvasGeometry,
  flowNodeAtPointer,
  flowNodeSize,
  flowRectsIntersect,
  flowValueAt,
  type FlowLocalState,
  flowNodeAt,
  type FlowDraftNode,
  type FlowGraph,
  type FlowGroup,
  type FlowNode,
  type FlowLayout,
  type FlowEventResponseCatalogEntry
} from '@salpland/editor-flow'

import { appendJsoncObjectProperty, escapePointerSegment } from '@salpland/json-source'
import { visibleFlowPosition } from '@salpland/editor-flow'
import { snapFlowCoordinate } from '@salpland/editor-flow'
import type { FlowLibraryPlacement } from './library'
import { newFlowDraftId, type FlowPendingPort } from './connections'
import type { FlowEditorWorkspaceProps } from './createFlowController'

type FlowPoint = { x: number; y: number }

export type Dependencies = {
  groupAt: (
    world: FlowPoint,
    exclude?: ((group: FlowGroup) => boolean) | undefined
  ) => FlowGroup | undefined
  selectedNode: Accessor<FlowNode | undefined>
  selectedGroupId: string | null
  graphIndex: Accessor<FlowGraphIndex>
  rootGroup: Accessor<FlowGroup | undefined>
  props: FlowEditorWorkspaceProps
  parsedValue: unknown
  graph: Accessor<FlowGraph>
  focusLibraryNode: (node: FlowNode) => void
  connectionError: string | null
  geometry: Accessor<FlowCanvasGeometry>
  commitAndSelect: (
    edit: string | ((source: string) => string | null),
    nodeId: string,
    options?: {
      groupId?: string | null | undefined
      position?: FlowPoint | undefined
      focus?: boolean | undefined
      before?: FlowLocalState | undefined
    }
  ) => Promise<boolean>
  library: ReturnType<typeof import('./library').createFlowLibrary>
  snapToGrid: boolean
  captureFlowLocalState: () => FlowLocalState
  setDrafts: (next: FlowDraftNode[]) => void
  draftNodes: FlowDraftNode[]
  viewport: { x: number; y: number; scale: number }
  canvasSize: () => { width: number; height: number }
  layout: FlowLayout
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  selectedEdgeId: string | null
  markLayoutDirty: () => void
  emitState: () => void
  recordLocalFlowMutation: (before: FlowLocalState) => boolean
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  fitSelection: (markDirty?: boolean) => void
  addEvent: (
    name: string,
    value?: unknown,
    world?: FlowPoint | undefined,
    connect?: FlowPendingPort | undefined
  ) => Promise<boolean>
}
export function createFlowEntityCreation(deps: Dependencies) {
  function targetGroupFor(world?: FlowPoint): FlowGroup | undefined {
    if (world) {
      const dropped = deps.groupAt(world)
      if (dropped) return dropped
    }
    const selected = deps.selectedNode()
    const candidates = [
      selected?.kind === 'group' ? selected.id : undefined,
      selected?.kind === 'component' ? selected.groupId : undefined,
      deps.selectedGroupId ?? undefined
    ]
    for (const id of candidates) {
      const group = id ? deps.graphIndex().groups.get(id) : undefined
      if (group && !group.visualOnly) return group
    }
    return deps.rootGroup()
  }

  async function addComponent(name: string, value: unknown, world?: FlowPoint) {
    const targetGroup = targetGroupFor(world)
    if (!targetGroup || !deps.props.sourceResource || deps.props.readonly) return
    const pointer = `${targetGroup.pointer}/${escapePointerSegment(name)}`
    const targetValue = flowValueAt(deps.parsedValue, targetGroup.pointer)
    if (
      targetValue &&
      typeof targetValue === 'object' &&
      !Array.isArray(targetValue) &&
      Object.prototype.hasOwnProperty.call(targetValue, name)
    ) {
      const existing = flowNodeAtPointer(deps.graph(), pointer, 'component')
      if (existing) deps.focusLibraryNode(existing)
      deps.connectionError = `${name} already exists in ${targetGroup.label}.`
      return
    }
    const source = deps.props.sourceResource.snapshot().source
    const next =
      appendJsoncObjectProperty(source, targetGroup.pointer, name, value) ??
      (targetGroup.id === deps.rootGroup()?.id
        ? appendJsoncObjectProperty(source, deps.graph().rootPointer, 'components', {
            [name]: value
          })
        : null)
    if (!next) return
    // Only honor a drop position inside the destination cluster; elsewhere the
    // cluster would stretch to reach the card.
    const inside = world && deps.geometry().groups.get(targetGroup.id)
    const position = inside && world ? snapPoint(world) : undefined
    await deps.commitAndSelect(next, `component:${pointer}`, { groupId: targetGroup.id, position })
    deps.library.recordRecentComponent(name)
  }

  function snapPoint(point: FlowPoint): FlowPoint {
    return deps.snapToGrid
      ? { x: snapFlowCoordinate(point.x), y: snapFlowCoordinate(point.y) }
      : { x: Math.round(point.x), y: Math.round(point.y) }
  }

  function placeSchemaEventResponse(
    entry: FlowEventResponseCatalogEntry,
    world?: FlowPoint,
    options: { record?: boolean } = {}
  ): string | null {
    if (deps.props.readonly) return null
    const before = deps.captureFlowLocalState()
    const id = newFlowDraftId()
    const draft: FlowDraftNode = {
      id,
      name: entry.name,
      label: entry.label,
      value: entry.value === undefined ? undefined : JSON.parse(JSON.stringify(entry.value))
    }
    const nodeId = `response:draft:${id}`
    deps.setDrafts([...deps.draftNodes, draft])
    const size = flowNodeSize(flowNodeAt(deps.graph(), nodeId)!)
    let position = world
      ? snapPoint({ x: world.x - 12, y: world.y - 12 })
      : visibleFlowPosition(deps.viewport, deps.canvasSize(), size, deps.draftNodes.length - 1)
    if (!world) {
      // Unattached drafts read as independent graph objects. If the visible
      // placement lands inside a component-group cluster, move it just outside
      // that cluster while keeping it in the current viewport.
      for (const rect of deps.geometry().groups.values()) {
        if (flowRectsIntersect({ ...position, ...size }, rect))
          position = { x: rect.x + rect.width + 24, y: Math.max(position.y, rect.y) }
      }
    }
    deps.layout = { ...deps.layout, nodes: { ...deps.layout.nodes, [nodeId]: position } }
    deps.setSelection([nodeId], nodeId)
    deps.selectedEdgeId = null
    deps.markLayoutDirty()
    deps.emitState()
    if (options.record !== false) deps.recordLocalFlowMutation(before)
    if (!world) void deps.nextTick(() => deps.fitSelection())
    return nodeId
  }

  async function placeLibraryItem(placement: FlowLibraryPlacement, world?: FlowPoint) {
    if (deps.props.readonly) return
    if (placement.kind === 'component') await addComponent(placement.name, placement.value, world)
    else if (placement.kind === 'event') {
      const existing = deps.graphIndex().eventsByName.get(placement.name)
      if (existing) {
        deps.focusLibraryNode(existing)
        return
      }
      await deps.addEvent(placement.name, {}, world)
    } else placeSchemaEventResponse(placement.entry, world)
  }
  return { addComponent, snapPoint, placeSchemaEventResponse, placeLibraryItem }
}
