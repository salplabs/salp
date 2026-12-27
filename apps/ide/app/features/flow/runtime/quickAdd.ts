import type {
  FlowEditorWorkspaceProps,
  FlowContextTarget,
  FlowQuickAddState
} from './createFlowController'
import type { Accessor } from '@solidjs/signals'

import {
  type FlowNode,
  type FlowPort,
  type FlowGraph,
  type FlowGraphIndex,
  type FlowLocalState,
  flowNodeAt,
  type FlowEventResponseCatalogEntry
} from '@salpland/editor-flow'

import {
  flowQuickAddContextForPort,
  type FlowQuickAddContext,
  type FlowQuickAddItem
} from '../flowQuickAdd'
import type { FlowLibraryPlacement } from './library'
import type { FlowPendingPort } from './connections'

type FlowPoint = { x: number; y: number }
type PendingPort = FlowPendingPort

export type Dependencies = {
  props: FlowEditorWorkspaceProps
  lastPointer: FlowPoint | null
  canvasCenter: () => FlowPoint
  contextTarget: FlowContextTarget | null
  quickAdd: FlowQuickAddState | null
  toWorld: (point: FlowPoint) => FlowPoint
  portOf: (nodeId: string, portId: string) => { node: FlowNode; port: FlowPort } | undefined
  nextTick: <T>(apply?: (() => T) | undefined) => Promise<T | void>
  canvas: HTMLElement | null
  addComponent: (name: string, value: unknown, world?: FlowPoint | undefined) => Promise<void>
  connectPorts: (
    pending: FlowPendingPort,
    targetNodeId: string,
    targetPortId: string,
    transactionOverride?: FlowLocalState | undefined
  ) => Promise<boolean>
  graph: Accessor<FlowGraph>
  selectNodeById: (nodeId: string) => void
  graphIndex: Accessor<FlowGraphIndex>
  connectionError: string | null
  addEvent: (
    name: string,
    value?: unknown,
    world?: FlowPoint | undefined,
    connect?: FlowPendingPort | undefined
  ) => Promise<boolean>
  groupConnectionEdit: (
    pending: FlowPendingPort,
    groupName: string
  ) => ((source: string) => string | null) | null
  commitSource: (
    edit: string | ((source: string) => string | null),
    transactionBefore?: FlowLocalState,
    afterCommit?: (() => void | Promise<void>) | undefined
  ) => Promise<boolean>
  createGroup: (
    name: string,
    connect?: FlowPendingPort | undefined,
    world?: FlowPoint | undefined
  ) => Promise<boolean>
  captureFlowLocalState: () => FlowLocalState
  placeSchemaEventResponse: (
    entry: FlowEventResponseCatalogEntry,
    world?: FlowPoint | undefined,
    options?: { record?: boolean | undefined }
  ) => string | null
  recordLocalFlowMutation: (before: FlowLocalState) => boolean
  library: ReturnType<typeof import('./library').createFlowLibrary>
  placeLibraryItem: (
    placement: FlowLibraryPlacement,
    world?: FlowPoint | undefined
  ) => Promise<void>
  canvasPoint: (event: { clientX: number; clientY: number }) => FlowPoint
}
export function createFlowQuickAdd(deps: Dependencies) {
  function openQuickAdd(
    screen?: FlowPoint,
    context: FlowQuickAddContext = 'any',
    connection?: PendingPort
  ) {
    if (deps.props.readonly) return
    const point = screen ?? deps.lastPointer ?? deps.canvasCenter()
    deps.contextTarget = null
    deps.quickAdd = { screen: point, world: deps.toWorld(point), context, connection }
  }

  function openQuickAddForConnection(pending: PendingPort, screen: FlowPoint) {
    const entry = deps.portOf(pending.nodeId, pending.portId)
    const context = entry ? flowQuickAddContextForPort(entry.node, entry.port) : null
    if (context) openQuickAdd(screen, context, pending)
  }

  function closeQuickAdd() {
    deps.quickAdd = null
    void deps.nextTick(() => deps.canvas?.focus({ preventScroll: true }))
  }

  async function runQuickAdd(item: FlowQuickAddItem) {
    const state = deps.quickAdd
    deps.quickAdd = null
    if (!state || deps.props.readonly) return
    const { world, connection } = state
    if (item.kind === 'component') {
      await deps.addComponent(item.name, item.value, world)
    } else if (item.kind === 'event') {
      if (item.existingId) {
        if (connection)
          await deps.connectPorts(
            connection,
            item.existingId,
            `port:${flowNodeAt(deps.graph(), item.existingId)?.pointer}:input`
          )
        else deps.selectNodeById(item.existingId)
      } else if (deps.graphIndex().eventsByName.has(item.name)) {
        deps.connectionError = `An event named ${item.name} already exists.`
      } else {
        await deps.addEvent(item.name, {}, world, connection)
      }
    } else if (item.kind === 'group') {
      if (item.existingId && connection) {
        const edit = deps.groupConnectionEdit(connection, item.name)
        if (edit) await deps.commitSource(edit)
      } else if (item.existingId) {
        deps.selectNodeById(item.existingId)
      } else {
        await deps.createGroup(item.name, connection, world)
      }
    } else {
      const before = deps.captureFlowLocalState()
      const draftId = deps.placeSchemaEventResponse(item.entry, world, { record: !connection })
      if (draftId && connection) {
        const inputPort = flowNodeAt(deps.graph(), draftId)?.ports?.find(
          port => port.direction === 'input'
        )
        const connected = inputPort
          ? await deps.connectPorts(connection, draftId, inputPort.id, before)
          : false
        // A failed insertion keeps the configured draft as an undoable placement.
        if (!connected) deps.recordLocalFlowMutation(before)
      }
    }
    void deps.nextTick(() => deps.canvas?.focus({ preventScroll: true }))
  }

  /** Whether a library drag at this point would land on the canvas. */
  function libraryDragOver(point: { clientX: number; clientY: number }) {
    const canvas = deps.canvas
    if (!canvas || !deps.library.snapshot().draggingPlacement || deps.props.readonly) return false
    return canvas.contains(canvas.ownerDocument.elementFromPoint(point.clientX, point.clientY))
  }

  function dropLibraryItem(point: { clientX: number; clientY: number }) {
    const placement = deps.library.snapshot().draggingPlacement
    const over = libraryDragOver(point)
    deps.library.endLibraryDrag()
    if (!placement || !over) return
    void deps.placeLibraryItem(placement, deps.toWorld(deps.canvasPoint(point)))
  }
  return {
    openQuickAdd,
    openQuickAddForConnection,
    closeQuickAdd,
    runQuickAdd,
    libraryDragOver,
    dropLibraryItem
  }
}
