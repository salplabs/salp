import type { FlowState } from './state'
import { createMemo as computed } from '@solidjs/signals'
import { whenSettled as nextTick } from '~/runtime/settled'
import type { Accessor as ComputedRef } from '@solidjs/signals'

import {
  flowDescendants,
  flowLayoutNodePosition,
  flowNodeAtPointer,
  flowValueAt,
  normalizeFlowConnection,
  type FlowConnectionContext,
  type FlowGraphIndex,
  type FlowNormalizedConnection,
  type FlowPort,
  isFlowResponseNode,
  type FlowLocalState,
  flowNodeAt,
  type FlowDraftNode,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  preserveFlowLayoutPositions,
  repairFlowLayout,
  type FlowLayout
} from '@salpland/editor-flow'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { lastPointerSegmentOf, parentPointerOf } from '@salpland/json-source'
import {
  appendFlowEventFilter,
  appendFlowEventGroupReference,
  appendFlowFilter,
  appendFlowResponseToTarget,
  changeFlowGroupReferenceOperation,
  connectFlowEventResponse,
  connectFlowGroupResponse,
  copyFlowResponseToTarget,
  detachFlowResponse,
  disconnectFlowEventResponse,
  removeFlowGroupReference,
  setFlowEdgeWeight
} from '../flowSourceEdit'
import { removeFlowDraftPropertyItem, replaceFlowDraftValue } from '../flowDraftEdit'
import { flowPortAction, isFlowEditableEdge } from '../flowCanvasView'
import { flowNodeName } from '../flowInspectorModel'
import { createGenerationGate } from '@salpland/task-queue'

export type FlowPendingPort = { nodeId: string; portId: string }

type SourceEdit = string | ((source: string) => string | null)

const ROOT_GROUP_LABEL = 'Root components'

export function newFlowDraftId() {
  return `response-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/** Everything connection editing needs from the workspace; nothing else leaks in. */
type FlowConnectionDeps = {
  props: { readonly?: boolean; sourceResource?: DocumentResource<unknown> }
  graphIndex: ComputedRef<FlowGraphIndex>
  queryGraph(): FlowGraph
  queryGraphIndex(): FlowGraphIndex
  querySelectedEdge(): FlowEdge | undefined
  selectedEdge: ComputedRef<FlowEdge | undefined>
  connectionContext: () => FlowConnectionContext
  portOf: (nodeId: string, portId: string) => { node: FlowNode; port: FlowPort } | undefined
  draftForNode: (node: FlowNode | undefined) => FlowDraftNode | undefined
  commitSource: (
    edit: SourceEdit,
    before?: FlowLocalState,
    afterCommit?: () => void | Promise<void>
  ) => Promise<boolean>
  captureFlowLocalState: () => FlowLocalState
  localGesture: (change: () => void) => void
  setDrafts: (drafts: FlowDraftNode[]) => void
  setSelection: (ids: Iterable<string>, primaryId?: string | null) => void
  markLayoutDirty: () => void
  emitState: () => void
  selectEdge: (edge: FlowEdge) => void
  selectNode: (node: FlowNode) => void
  /** Leave any other pointer gesture before a wire starts. */
  beginPointerMode: () => void
  trackPointer: () => void
  untrackPointer: () => void
}

/**
 * Port wiring and connection editing. Every supported port pair resolves to a
 * single source edit (or a local draft edit); detached drafts are inserted
 * and removed in the same transaction so undo restores both together.
 */
export function createFlowConnections(deps: FlowConnectionDeps, commandState: FlowState) {
  const {
    props,
    graphIndex,
    selectedEdge,
    queryGraph,
    queryGraphIndex,
    querySelectedEdge,
    connectionContext,
    portOf,
    draftForNode,
    commitSource,
    captureFlowLocalState,
    localGesture,
    setDrafts,
    setSelection,
    markLayoutDirty,
    emitState,
    selectEdge,
    selectNode,
    beginPointerMode,
    trackPointer,
    untrackPointer
  } = deps
  const { connectingPort, disconnectingPortId } = commandState
  let completedPortClick: string | null = null
  const connectionGate = createGenerationGate()
  const newDraftId = newFlowDraftId
  type PendingPort = FlowPendingPort

  function restoreConnectionLayout(
    snapshot = commandState.snapshot().connectionLayoutSnapshot,
    generation = connectionGate.generation
  ) {
    if (!snapshot || !connectionGate.isCurrent(generation) || commandState.snapshot().closing)
      return
    const restored = preserveFlowLayoutPositions(commandState.snapshot().layout, snapshot)
    const positionsChanged =
      JSON.stringify(restored.nodes) !== JSON.stringify(commandState.snapshot().layout.nodes) ||
      JSON.stringify(restored.groups) !== JSON.stringify(commandState.snapshot().layout.groups)
    commandState.update(_flowDraft => {
      _flowDraft.layout = restored
    })
    if (positionsChanged) markLayoutDirty()
    commandState.update(_flowDraft => {
      _flowDraft.connectionLayoutSnapshot = null
    })
  }

  function clearConnectionSnapshot(generation = connectionGate.generation) {
    if (connectionGate.isCurrent(generation))
      commandState.update(_flowDraft => {
        _flowDraft.connectionLayoutSnapshot = null
      })
  }

  function portAction(port: FlowPort): '+' | '−' {
    return flowPortAction(queryGraph(), port)
  }

  const disconnectingEdges = computed(() =>
    (graphIndex().edgesByPort.get(commandState.disconnectingPortId() ?? '') ?? []).filter(
      edge => edge.toPort === commandState.disconnectingPortId() && isFlowEditableEdge(edge)
    )
  )

  function canDeleteEdge(
    edge: FlowEdge | undefined,
    index: FlowGraphIndex,
    receiver: string | null
  ) {
    if (!edge) return false
    const port = edge.fromPort ? index.ports.get(edge.fromPort)?.port : undefined
    return (
      port?.multiplicity === 'one' ||
      receiver === edge.id ||
      (edge.kind === 'reference' && (edge.label === 'add' || edge.label === 'remove')) ||
      edge.connectionType === 'response' ||
      edge.connectionType === 'filter-flow'
    )
  }
  const canDeleteSelectedEdge = computed(() =>
    canDeleteEdge(selectedEdge(), graphIndex(), commandState.receiverSelectedEdgeId())
  )

  function edgeRemovalLabel(edge: FlowEdge): string {
    const source = flowNodeAt(queryGraph(), edge.from)
    const step = edge.sourcePointer ? lastPointerSegmentOf(parentPointerOf(edge.sourcePointer)) : ''
    return (
      `${flowNodeName(source)}: ${edge.label ?? edge.kind}` +
      (/^\d+$/.test(step) ? ` · step ${Number(step) + 1}` : '') +
      (edge.dataPointer ? ` · weight ${edge.data?.weight ?? 1}` : '')
    )
  }

  async function disconnectReceivingEdge(edge: FlowEdge) {
    commandState.update(_flowDraft => {
      _flowDraft.disconnectingPortId = null
    })
    selectEdge(edge)
    commandState.update(_flowDraft => {
      _flowDraft.receiverSelectedEdgeId = edge.id
    })
    await deleteSelectedEdge()
  }

  function onPortClick(node: FlowNode, portId: string) {
    // A native click follows pointer-up/keyboard activation; it must not
    // immediately remove the connection that the gesture just completed.
    if (completedPortClick === portId) {
      completedPortClick = null
      return
    }
    if (commandState.snapshot().connectingPort) void completeConnection(node, portId)
    else removePortConnection(node, portId)
  }

  function onPortKeydown(event: KeyboardEvent, node: FlowNode, portId: string) {
    const port = portOf(node.id, portId)?.port
    if (commandState.snapshot().connectingPort) void completeConnection(node, portId)
    else if (port && portAction(port) === '−') removePortConnection(node, portId)
    else startConnection(event, node, portId)
  }

  function removePortConnection(node: FlowNode, portId: string) {
    if (props.readonly) return
    const port = portOf(node.id, portId)?.port
    if (!port || portAction(port) !== '−') return
    const edges = (queryGraphIndex().edgesByPort.get(port.id) ?? []).filter(
      edge =>
        (port.direction === 'input' ? edge.toPort === port.id : edge.fromPort === port.id) &&
        isFlowEditableEdge(edge)
    )
    if (edges.length === 1) void disconnectReceivingEdge(edges[0]!)
    else if (edges.length > 1) {
      commandState.update(_flowDraft => {
        _flowDraft.disconnectingPortId = port.id
      })
    }
  }

  function startConnection(event: Event, node: FlowNode, portId: string) {
    if (props.readonly) return
    event.preventDefault()
    event.stopPropagation()
    completedPortClick = null
    const port = portOf(node.id, portId)?.port
    if (!port || portAction(port) === '−') return
    connectionGate.bump()
    beginPointerMode()
    commandState.update(_flowDraft => {
      _flowDraft.connectionLayoutSnapshot = {
        nodes: { ...commandState.snapshot().layout.nodes },
        groups: { ...commandState.snapshot().layout.groups }
      }
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionError = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectingPort = { nodeId: node.id, portId }
    })
    const pointerEvent = event as PointerEvent
    commandState.update(_flowDraft => {
      _flowDraft.connectionPointer = { x: pointerEvent.clientX ?? 0, y: pointerEvent.clientY ?? 0 }
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionStart = { x: pointerEvent.clientX ?? 0, y: pointerEvent.clientY ?? 0 }
    })
    selectNode(node)
    trackPointer()
  }

  function cancelConnection() {
    connectionGate.bump()
    commandState.update(_flowDraft => {
      _flowDraft.connectingPort = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionLayoutSnapshot = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionPointer = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionStart = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionError = null
    })
    untrackPointer()
  }

  function appendDraftFilter(
    owner: FlowDraftNode,
    pointer: string,
    value: unknown,
    consumeId?: string
  ): boolean {
    if (owner.id === consumeId) return false
    const array = flowValueAt(owner.value, pointer.replace(`draft:${owner.id}`, ''))
    if (!Array.isArray(array)) return false
    const nextDraft = replaceFlowDraftValue(owner, pointer, [...array, value])
    if (!nextDraft) return false
    localGesture(() => {
      setDrafts(
        commandState
          .snapshot()
          .draftNodes.map(draft => (draft.id === owner.id ? nextDraft : draft))
          .filter(draft => draft.id !== consumeId)
      )
      if (consumeId)
        commandState.update(_flowDraft => {
          _flowDraft.layout = {
            ...commandState.snapshot().layout,
            nodes: Object.fromEntries(
              Object.entries(commandState.snapshot().layout.nodes).filter(
                ([id]) => id !== `response:draft:${consumeId}`
              )
            )
          }
        })
      const id = `response:draft:${owner.id}`
      setSelection([id], id)
    })
    emitState()
    return true
  }

  /** Source edit that points an event-trigger output at an event name. */
  function eventConnectionEdit(pending: PendingPort, eventName: string) {
    const port = portOf(pending.nodeId, pending.portId)?.port
    return (source: string) =>
      port ? connectFlowEventResponse(source, port.pointer, eventName) : null
  }

  /** Source edit that adds a group reference from an add/remove output. */
  function groupConnectionEdit(pending: PendingPort, groupName: string) {
    const entry = portOf(pending.nodeId, pending.portId)
    const ownerKind = entry?.port.ownerKind ?? entry?.node.kind
    if (!entry || !ownerKind || !['event', 'sequence', 'randomize'].includes(ownerKind)) return null
    const container = ownerKind as 'event' | 'sequence' | 'randomize'
    const operation = entry.port.operation ?? (entry.port.kind === 'group-add' ? 'add' : 'remove')
    return (source: string) =>
      connectFlowGroupResponse(
        source,
        entry.port.ownerPointer ?? entry.port.pointer,
        operation,
        groupName,
        container
      )
  }

  async function completeConnection(node: FlowNode, targetPortId: string) {
    untrackPointer()
    const pending = commandState.snapshot().connectingPort
    if (pending) completedPortClick = targetPortId
    commandState.update(_flowDraft => {
      _flowDraft.connectingPort = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionPointer = null
    })
    commandState.update(_flowDraft => {
      _flowDraft.connectionStart = null
    })
    if (!pending) {
      clearConnectionSnapshot()
      return
    }
    await connectPorts(pending, node.id, targetPortId)
  }

  async function failConnection(generation: number, message?: string): Promise<false> {
    clearConnectionSnapshot(generation)
    if (message)
      commandState.update(_flowDraft => {
        _flowDraft.connectionError = message
      })
    return false
  }

  /** Write a connection between two ports. Every supported pair resolves to one source edit. */
  async function connectPorts(
    pending: PendingPort,
    targetNodeId: string,
    targetPortId: string,
    transactionOverride?: FlowLocalState
  ): Promise<boolean> {
    const generation = connectionGate.generation
    const snapshot = commandState.snapshot().connectionLayoutSnapshot
    const resource = props.sourceResource
    if (!resource || props.readonly) return failConnection(generation)
    const source = portOf(pending.nodeId, pending.portId)
    const target = portOf(targetNodeId, targetPortId)
    const connection = normalizeFlowConnection(
      connectionContext(),
      source?.node,
      source?.port,
      target?.node,
      target?.port
    )
    if (!connection)
      return failConnection(
        generation,
        'Those ports are not compatible. Choose a highlighted target.'
      )
    const commit = (
      edit: string | null | ((source: string) => string | null),
      message: string,
      before?: FlowLocalState
    ) =>
      edit
        ? commitSource(edit, before, () => restoreConnectionLayout(snapshot, generation)).then(
            committed => committed || failConnection(generation, message)
          )
        : failConnection(generation, message)
    const { sourcePort, targetPort, sourceNode, targetNode } = connection
    const current = resource.snapshot().source

    if (sourcePort.connectionType === 'group-add' || sourcePort.connectionType === 'group-remove') {
      const edit = groupConnectionEdit(
        { nodeId: sourceNode.id, portId: sourcePort.id },
        lastPointerSegmentOf(targetNode.pointer)
      )
      return edit
        ? commit(edit, 'Could not save the group connection.')
        : failConnection(generation)
    }
    const targetDraft = draftForNode(targetNode)
    if (connection.draftInsert && targetDraft && targetPort.kind === 'filter') {
      const insertion = draftForNode(sourceNode)
      if (
        !insertion ||
        !appendDraftFilter(targetDraft, targetPort.pointer, insertion.value, insertion.id)
      )
        return failConnection(generation)
      clearConnectionSnapshot(generation)
      return true
    }
    const sourceDraft = draftForNode(sourceNode)
    if (
      sourcePort.kind === 'filter' &&
      sourcePort.connectionType === 'response' &&
      sourceDraft &&
      !connection.draftInsert
    ) {
      if (!appendDraftFilter(sourceDraft, sourcePort.pointer, targetNode.value))
        return failConnection(generation)
      clearConnectionSnapshot(generation)
      return true
    }
    if (
      connection.filterPlacement === 'source-copy' ||
      connection.filterPlacement === 'event-copy'
    ) {
      const edit =
        connection.filterPlacement === 'source-copy'
          ? appendFlowEventFilter(
              current,
              sourcePort.pointer,
              connection.filterFieldPointer!,
              targetNode.value
            )
          : appendFlowFilter(current, `${targetNode.pointer}/filters`, sourceNode.value)
      return commit(
        edit,
        'Could not attach the condition. Existing filters must be composed through a logical group.'
      )
    }
    if (connection.draftInsert && sourceDraft)
      return insertDraft(connection, sourceDraft, snapshot, generation, transactionOverride)
    if (sourcePort.connectionType === 'response' && isFlowResponseNode(targetNode)) {
      const edit =
        sourcePort.kind === 'filter' && targetNode.summary === 'filters'
          ? appendFlowFilter(current, sourcePort.pointer, targetNode.value)
          : sourceNode.flowScopePointer && sourcePort.kind === 'response'
            ? copyFlowResponseToTarget(
                current,
                targetNode.pointer,
                sourceNode.flowScopePointer,
                'event'
              )
            : sourceNode.kind === 'event' ||
                sourceNode.kind === 'sequence' ||
                sourceNode.kind === 'randomize'
              ? copyFlowResponseToTarget(
                  current,
                  targetNode.pointer,
                  sourceNode.pointer,
                  sourceNode.kind
                )
              : null
      return commit(
        edit,
        'Could not place that response here. Choose a different response container.'
      )
    }
    if (targetNode.kind === 'group' && targetPort.connectionType === 'group-target') {
      if (
        sourceNode.label === ROOT_GROUP_LABEL ||
        queryGraphIndex().groups.get(targetNode.id)?.visualOnly
      ) {
        return failConnection(generation, 'Visual category groups cannot be connection targets.')
      }
      const eventName = flowResponseEventName(
        flowValueAt(commandState.snapshot().parsedValue, sourcePort.pointer)
      )
      const targetEvent = eventName ? queryGraphIndex().eventsByName.get(eventName) : undefined
      if (!targetEvent)
        return failConnection(
          generation,
          'Connect a component event response to an entity event first.'
        )
      return commit(
        appendFlowEventGroupReference(
          current,
          targetEvent.pointer,
          lastPointerSegmentOf(targetNode.pointer),
          'add'
        ),
        'Could not save the group connection.'
      )
    }
    const targetEvent =
      targetNode.kind === 'event'
        ? targetNode
        : targetNode.kind === 'filter' && targetPort.ownerKind === 'event'
          ? flowNodeAtPointer(queryGraph(), targetPort.ownerPointer ?? '', 'event')
          : undefined
    if (!targetEvent || targetPort.connectionType !== 'event-trigger')
      return failConnection(generation, 'Choose an entity event as the target.')
    const eventName = targetEvent.summary ?? lastPointerSegmentOf(targetEvent.pointer)
    if (!eventName) return failConnection(generation, 'The target event has no valid name.')
    if (sourceNode.kind === 'filter' && sourcePort.ownerKind === 'event')
      return failConnection(generation)
    return commit(
      connectFlowEventResponse(current, sourcePort.pointer, eventName),
      'Could not save the event connection.'
    )
  }

  async function insertDraft(
    connection: FlowNormalizedConnection,
    draft: FlowDraftNode,
    snapshot: Pick<FlowLayout, 'nodes' | 'groups'> | null,
    generation: number,
    transactionOverride?: FlowLocalState
  ): Promise<boolean> {
    const resource = props.sourceResource!
    const transactionBefore = transactionOverride ?? captureFlowLocalState()
    const current = resource.snapshot().source
    const { sourceNode, targetNode, targetPort } = connection
    const draftPosition = flowLayoutNodePosition(commandState.snapshot().layout, sourceNode)
    const targetEventName =
      targetNode.kind === 'event'
        ? (targetNode.summary ?? lastPointerSegmentOf(targetNode.pointer))
        : undefined
    const edit =
      connection.filterPlacement === 'source'
        ? appendFlowEventFilter(
            current,
            targetPort.pointer,
            connection.filterFieldPointer!,
            draft.value
          )
        : connection.filterPlacement === 'event'
          ? appendFlowFilter(current, `${targetNode.pointer}/filters`, draft.value)
          : targetPort.kind === 'filter' && draft.name === 'filters'
            ? appendFlowFilter(current, targetPort.pointer, draft.value)
            : targetNode.flowScopePointer && targetPort.kind === 'response'
              ? appendFlowResponseToTarget(
                  current,
                  targetNode.flowScopePointer,
                  'event',
                  draft.name,
                  draft.value
                )
              : targetNode.kind === 'event' ||
                  targetNode.kind === 'sequence' ||
                  targetNode.kind === 'randomize'
                ? appendFlowResponseToTarget(
                    current,
                    targetNode.pointer,
                    targetNode.kind,
                    draft.name,
                    draft.value,
                    targetEventName
                  )
                : null
    if (!edit) return failConnection(generation, 'Could not place that response here.')
    const committed = await commitSource(edit, transactionBefore, async () => {
      restoreConnectionLayout(snapshot, generation)
      // Remove the detached draft immediately after the source commit.
      // Waiting for the source-backed node to be rediscovered leaves two
      // response nodes visible and permits a second connection gesture to
      // append it again while the parent document is propagating.
      commandState.update(_flowDraft => {
        _flowDraft.draftNodes = commandState
          .snapshot()
          .draftNodes.filter(candidate => candidate.id !== draft.id)
      })
      commandState.update(_flowDraft => {
        _flowDraft.layout = {
          ...commandState.snapshot().layout,
          nodes: Object.fromEntries(
            Object.entries(commandState.snapshot().layout.nodes).filter(
              ([id]) => id !== sourceNode.id
            )
          )
        }
      })
      let attached: FlowNode | undefined
      for (let attempt = 0; attempt < 3 && !attached; attempt++) {
        await nextTick()
        attached = (queryGraphIndex().children.get(targetNode.id) ?? [])
          .filter(
            candidate =>
              isFlowResponseNode(candidate) &&
              candidate.summary === draft.name &&
              !candidate.pointer.startsWith('draft:')
          )
          .at(-1)
      }
      if (attached) {
        const origin = flowLayoutNodePosition(commandState.snapshot().layout, attached)
        const eventOwner =
          attached.flowTargetId === attached.parentId
            ? flowNodeAt(queryGraph(), attached.flowTargetId ?? '')
            : undefined
        const ownerPosition =
          eventOwner?.kind === 'event'
            ? flowLayoutNodePosition(commandState.snapshot().layout, eventOwner)
            : undefined
        const destination = ownerPosition
          ? { x: Math.min(draftPosition.x, ownerPosition.x), y: ownerPosition.y }
          : draftPosition
        const positioned = { ...commandState.snapshot().layout.nodes }
        for (const candidate of [attached, ...flowDescendants(queryGraph(), attached.id)]) {
          const position = flowLayoutNodePosition(commandState.snapshot().layout, candidate)
          positioned[candidate.id] = {
            x: position.x + destination.x - origin.x,
            y: position.y + destination.y - origin.y
          }
        }
        commandState.update(_flowDraft => {
          _flowDraft.layout = repairFlowLayout(queryGraph(), {
            ...commandState.snapshot().layout,
            nodes: positioned
          })
        })
        setSelection([attached.id], attached.id)
      } else {
        // The source is committed even if the host has not published the
        // next parsed graph yet. Do not retain the draft as a second response.
        setSelection([], null)
      }
      setDrafts(commandState.snapshot().draftNodes)
      markLayoutDirty()
      emitState()
    })
    return committed || failConnection(generation, 'Could not place that response here.')
  }

  function flowResponseEventName(value: unknown): string | null {
    if (typeof value === 'string') return value || null
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as Record<string, unknown>).event === 'string'
    )
      return (value as Record<string, string>).event || null
    return null
  }

  // ── Edge editing ────────────────────────────────────────────────────────
  const selectedGroupEdge = computed(() => {
    const edge = selectedEdge()
    return edge && edge.kind === 'reference' && (edge.label === 'add' || edge.label === 'remove')
      ? edge
      : undefined
  })

  function groupNameForEdge(edge: FlowEdge): string | null {
    const target = flowNodeAt(queryGraph(), edge.to)
    return target?.kind === 'group' && target.label !== ROOT_GROUP_LABEL
      ? lastPointerSegmentOf(target.pointer)
      : null
  }

  async function changeSelectedEdgeWeight(value: string | number) {
    const edge = querySelectedEdge()
    if (
      !edge?.dataPointer ||
      !props.sourceResource ||
      props.readonly ||
      String(value).trim() === ''
    )
      return
    const weight = Number(value)
    if (!Number.isFinite(weight) || weight < 0) return
    const next = setFlowEdgeWeight(props.sourceResource.snapshot().source, edge.dataPointer, weight)
    if (next) await commitSource(next)
  }

  async function changeSelectedEdgeOperation(operation: 'add' | 'remove') {
    const edge = selectedGroupEdge()
    if (!edge || !props.sourceResource || props.readonly || !edge.fromPort) return
    const port = queryGraphIndex().ports.get(edge.fromPort)?.port
    const groupName = groupNameForEdge(edge)
    if (!port || !groupName) return
    const next = changeFlowGroupReferenceOperation(
      props.sourceResource.snapshot().source,
      edge.sourcePointer ?? port.pointer,
      groupName,
      operation
    )
    if (next) {
      await commitSource(next, undefined, () => {
        commandState.update(_flowDraft => {
          _flowDraft.selectedEdgeId = null
        })
      })
    }
  }

  async function deleteSelectedEdge() {
    const edge = querySelectedEdge()
    if (
      !canDeleteEdge(
        querySelectedEdge(),
        queryGraphIndex(),
        commandState.snapshot().receiverSelectedEdgeId
      ) ||
      !edge ||
      !props.sourceResource ||
      props.readonly ||
      !edge.fromPort
    )
      return
    const port = queryGraphIndex().ports.get(edge.fromPort)?.port
    if (!port) return
    if (
      (edge.connectionType === 'response' || edge.connectionType === 'filter-flow') &&
      edge.toPort
    ) {
      const responseNode = edge.filterPointer
        ? flowNodeAtPointer(queryGraph(), edge.filterPointer, 'filter')
        : flowNodeAt(queryGraph(), edge.to)
      if (!isFlowResponseNode(responseNode)) return
      const owner = draftForNode(responseNode)
      const draftId = newDraftId()
      const draftNodeId = `response:draft:${draftId}`
      const position = flowLayoutNodePosition(commandState.snapshot().layout, responseNode)
      if (owner) {
        const nextOwner = removeFlowDraftPropertyItem(owner, responseNode.pointer)
        if (!nextOwner) return
        localGesture(() => {
          setDrafts([
            ...commandState
              .snapshot()
              .draftNodes.map(draft => (draft.id === owner.id ? nextOwner : draft)),
            {
              id: draftId,
              name: 'filters',
              label: responseNode.label,
              value: responseNode.value
            }
          ])
          commandState.update(_flowDraft => {
            _flowDraft.layout = {
              ...commandState.snapshot().layout,
              nodes: { ...commandState.snapshot().layout.nodes, [draftNodeId]: position }
            }
          })
          commandState.update(_flowDraft => {
            _flowDraft.selectedEdgeId = null
          })
          setSelection([draftNodeId], draftNodeId)
        })
        emitState()
        return
      }
      const detached = detachFlowResponse(
        props.sourceResource.snapshot().source,
        responseNode.pointer
      )
      if (!detached) return
      const draft: FlowDraftNode = {
        id: draftId,
        name: responseNode.kind === 'filter' ? 'filters' : detached.name,
        label: responseNode.label,
        value: detached.value
      }
      await commitSource(detached.source, undefined, () => {
        setDrafts([...commandState.snapshot().draftNodes, draft])
        commandState.update(_flowDraft => {
          _flowDraft.layout = {
            ...commandState.snapshot().layout,
            nodes: { ...commandState.snapshot().layout.nodes, [draftNodeId]: position }
          }
        })
        markLayoutDirty()
        commandState.update(_flowDraft => {
          _flowDraft.selectedEdgeId = null
        })
        setSelection([draftNodeId], draftNodeId)
        emitState()
      })
      return
    }
    const groupName = groupNameForEdge(edge)
    const next =
      groupName && edge.kind === 'reference'
        ? removeFlowGroupReference(
            props.sourceResource.snapshot().source,
            edge.sourcePointer ?? port.pointer,
            groupName
          )
        : edge.kind === 'event'
          ? disconnectFlowEventResponse(props.sourceResource.snapshot().source, port.pointer)
          : null
    if (next) {
      await commitSource(next, undefined, () => {
        commandState.update(_flowDraft => {
          _flowDraft.selectedEdgeId = null
        })
      })
    }
  }

  return {
    connectingPort,
    disconnectingPortId,
    disconnectingEdges,
    canDeleteSelectedEdge,
    selectedGroupEdge,
    clearConnectionSnapshot,
    connectionGenerationValue: () => connectionGate.generation,
    edgeRemovalLabel,
    disconnectReceivingEdge,
    onPortClick,
    onPortKeydown,
    startConnection,
    cancelConnection,
    completeConnection,
    connectPorts,
    eventConnectionEdit,
    groupConnectionEdit,
    changeSelectedEdgeWeight,
    changeSelectedEdgeOperation,
    deleteSelectedEdge
  }
}
