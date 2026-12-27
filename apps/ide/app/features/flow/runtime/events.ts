import type { Accessor } from '@solidjs/signals'

import {
  type FlowGraph,
  type FlowGraphIndex,
  type FlowNode,
  type FlowLayout,
  flowNodeAtPointer,
  type FlowLocalState,
  renameFlowLayoutPointer
} from '@salpland/editor-flow'
import type { FlowEditorWorkspaceProps } from './createFlowController'
import { escapePointerSegment, parentPointerOf } from '@salpland/json-source'
import { appendFlowEvent, renameFlowEvent } from '../flowSourceEdit'
import type { FlowPendingPort } from './connections'

type FlowPoint = { x: number; y: number }
type PendingPort = FlowPendingPort

export type Dependencies = {
  graph: Accessor<FlowGraph>
  props: FlowEditorWorkspaceProps
  eventConnectionEdit: (
    pending: FlowPendingPort,
    eventName: string
  ) => (source: string) => string | null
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
  snapPoint: (point: FlowPoint) => FlowPoint
  eventNameDraft: string
  eventDialogError: string | null
  eventDialogOpen: boolean
  graphIndex: Accessor<FlowGraphIndex>
  selectedNode: Accessor<FlowNode | undefined>
  connectionError: string | null
  commitSource: (
    edit: string | ((source: string) => string | null),
    transactionBefore?: FlowLocalState,
    afterCommit?: (() => void | Promise<void>) | undefined
  ) => Promise<boolean>
  layout: FlowLayout
  markLayoutDirty: () => void
  setSelection: (ids: Iterable<string>, primaryId?: string | null | undefined) => void
  emitState: () => void
}
export function createFlowEvents(deps: Dependencies) {
  function eventPointer(name: string) {
    return `${deps.graph().rootPointer}/events/${escapePointerSegment(name.trim())}`
  }

  async function addEvent(
    name: string,
    value: unknown = {},
    world?: FlowPoint,
    connect?: PendingPort
  ): Promise<boolean> {
    if (!deps.props.sourceResource || deps.props.readonly) return false
    const trimmed = name.trim()
    if (!trimmed) return false
    const root = deps.graph().rootPointer
    const wire = connect ? deps.eventConnectionEdit(connect, trimmed) : null
    return deps.commitAndSelect(
      source => {
        const created = appendFlowEvent(source, root, trimmed, value)
        return created && wire ? wire(created) : created
      },
      `event:${eventPointer(trimmed)}`,
      { position: world ? deps.snapPoint(world) : undefined }
    )
  }

  function addNewEvent() {
    if (deps.props.readonly) return
    deps.eventNameDraft = 'demo:new_event'
    deps.eventDialogError = null
    deps.eventDialogOpen = true
  }

  function closeEventDialog() {
    deps.eventDialogOpen = false
    deps.eventNameDraft = ''
    deps.eventDialogError = null
  }

  async function submitEventDialog() {
    const name = deps.eventNameDraft.trim()
    if (!name) {
      deps.eventDialogError = 'Enter an event name.'
      return
    }
    if (deps.graphIndex().eventsByName.has(name)) {
      deps.eventDialogError = 'That event already exists.'
      return
    }
    if (await addEvent(name, {})) closeEventDialog()
    else deps.eventDialogError = 'The event could not be added to this entity.'
  }

  async function renameSelectedEvent(name: string) {
    const node = deps.selectedNode()
    if (!node || node.kind !== 'event' || !deps.props.sourceResource || deps.props.readonly) return
    const nextName = name.trim()
    if (!nextName || nextName === node.summary) return
    const existing = deps.graphIndex().eventsByName.get(nextName)
    if (existing && existing.id !== node.id) {
      deps.connectionError = `An event named ${nextName} already exists.`
      return
    }
    const gate = flowNodeAtPointer(deps.graph(), `${node.pointer}/filters`, 'filter')
    const references = deps
      .graph()
      .edges.filter(edge => edge.kind === 'event' && (edge.to === node.id || edge.to === gate?.id))
      .flatMap(edge => {
        const port = edge.fromPort ? deps.graphIndex().ports.get(edge.fromPort)?.port : undefined
        return port ? [port.pointer] : []
      })
    const next = renameFlowEvent(
      deps.props.sourceResource.snapshot().source,
      node.pointer,
      nextName,
      references
    )
    if (!next) return
    await deps.commitSource(next, undefined, () => {
      const nextPointer = `${parentPointerOf(node.pointer)}/${escapePointerSegment(nextName)}`
      const nextId = `event:${nextPointer}`
      deps.layout = renameFlowLayoutPointer(deps.layout, node.pointer, nextPointer)
      deps.markLayoutDirty()
      deps.setSelection([nextId], nextId)
      deps.emitState()
    })
  }
  return {
    addEvent,
    addNewEvent,
    closeEventDialog,
    submitEventDialog,
    renameSelectedEvent
  }
}
