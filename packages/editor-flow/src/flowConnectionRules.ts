import { flowNodeAtPointer } from './flowGraphIndex'
import { decodePointerSegment, parentPointerOf } from '@salpland/json-source'
import type { FlowDraftNode, FlowGraph, FlowNode, FlowPort } from './flowModel'

export type FlowConnectionContext = {
  graph: FlowGraph
  drafts: readonly FlowDraftNode[]
  /** Parsed source document, used to inspect the value behind a port. */
  document: unknown
}

export type FlowNormalizedConnection = {
  sourceNode: FlowNode
  sourcePort: FlowPort
  targetNode: FlowNode
  targetPort: FlowPort
  /** The source is a detached draft that is inserted at the target. */
  draftInsert?: boolean
  filterPlacement?: 'source' | 'event' | 'source-copy' | 'event-copy'
  filterFieldPointer?: string
}

export function flowValueAt(value: unknown, pointer: string): unknown {
  let current = value
  for (const segment of pointer.split('/').slice(1)) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[decodePointerSegment(segment)]
  }
  return current
}

/** The detached draft that owns a node (the draft root or one of its filter children). */
export function flowDraftFor(
  node: FlowNode | undefined,
  drafts: readonly FlowDraftNode[]
): FlowDraftNode | undefined {
  if (!node?.pointer.startsWith('draft:')) return undefined
  const id = node.pointer.slice('draft:'.length).split('/')[0]
  return drafts.find(draft => draft.id === id)
}

export function isFlowDraftRoot(
  node: FlowNode | undefined,
  drafts: readonly FlowDraftNode[]
): boolean {
  const draft = flowDraftFor(node, drafts)
  return Boolean(draft && node?.pointer === `draft:${draft.id}`)
}

function isFlowResponseHub(node: FlowNode, port: FlowPort): boolean {
  return (
    port.connectionType === 'response' &&
    port.direction === 'output' &&
    (node.kind === 'event' ||
      node.kind === 'sequence' ||
      node.kind === 'randomize' ||
      ((node.kind === 'component' || node.kind === 'filter') &&
        (port.kind === 'filter' ||
          (node.flowScopePointer !== undefined && port.kind === 'response'))))
  )
}

function flowHubAcceptsResponse(node: FlowNode, port: FlowPort, response: FlowNode): boolean {
  if (port.kind === 'filter') return response.summary === 'filters'
  // A sequence/randomize condition must gate an existing step, rather than
  // becoming a separate actionless response step.
  return response.summary !== 'filters' || node.kind === 'event'
}

function isFlowResponseInput(node: FlowNode, port: FlowPort): boolean {
  return (
    (port.connectionType === 'response' ||
      (node.kind === 'filter' && port.connectionType === 'event-trigger')) &&
    port.direction === 'input' &&
    ['response', 'filter', 'sequence', 'randomize'].includes(node.kind)
  )
}

function eventAtPointer(graph: FlowGraph, pointer: string | undefined): FlowNode | undefined {
  return pointer ? flowNodeAtPointer(graph, pointer, 'event') : undefined
}

/**
 * Resolve a port pair into a directed, writable connection or reject it.
 *
 * Both drag directions normalize to the same action. Several pairs are
 * deliberately rewritten: a detached draft is always the inserted side, and an
 * event condition targets the event rather than its gate.
 */
export function normalizeFlowConnection(
  context: FlowConnectionContext,
  firstNode: FlowNode | undefined,
  first: FlowPort | undefined,
  secondNode: FlowNode | undefined,
  second: FlowPort | undefined
): FlowNormalizedConnection | null {
  if (
    !firstNode ||
    !first ||
    !secondNode ||
    !second ||
    first.id === second.id ||
    firstNode.id === secondNode.id
  )
    return null
  const { graph, drafts } = context
  const outputInput: FlowNormalizedConnection | null =
    first.direction === 'output' && second.direction === 'input'
      ? { sourceNode: firstNode, sourcePort: first, targetNode: secondNode, targetPort: second }
      : second.direction === 'output' && first.direction === 'input'
        ? { sourceNode: secondNode, sourcePort: second, targetNode: firstNode, targetPort: first }
        : null

  if (outputInput?.sourcePort.connectionType === 'event-trigger') {
    const { sourceNode, sourcePort, targetNode, targetPort } = outputInput
    if (sourceNode.kind === 'filter' && sourcePort.ownerKind === 'event') {
      const targetPointer =
        targetNode.kind === 'event' ? targetNode.pointer : targetPort.ownerPointer
      return targetPointer === sourcePort.ownerPointer ? outputInput : null
    }
    if (sourceNode.kind === 'filter' && !sourceNode.flowEventPointer) {
      const event =
        targetNode.kind === 'event'
          ? targetNode
          : targetPort.ownerKind === 'event'
            ? eventAtPointer(graph, targetPort.ownerPointer)
            : undefined
      if (!event) return null
      const rootDraft = isFlowDraftRoot(sourceNode, drafts)
      return {
        ...outputInput,
        targetNode: event,
        draftInsert: rootDraft,
        filterPlacement: rootDraft ? 'event' : 'event-copy'
      }
    }
    if (targetNode.kind === 'filter' && targetPort.connectionType === 'event-trigger') {
      if (targetPort.ownerKind === 'event') return outputInput
      const sourceValue = flowValueAt(context.document, sourcePort.pointer)
      const filterFieldPointer =
        sourcePort.filterPointer ??
        (sourcePort.pointer.endsWith('/event')
          ? `${parentPointerOf(sourcePort.pointer)}/filters`
          : sourceValue && typeof sourceValue === 'object' && !Array.isArray(sourceValue)
            ? `${sourcePort.pointer}/filters`
            : sourceNode.summary === 'trigger'
              ? `${sourcePort.pointer}/filters`
              : undefined)
      if (!filterFieldPointer) return null
      if (isFlowDraftRoot(targetNode, drafts)) {
        return {
          sourceNode: targetNode,
          sourcePort: targetPort,
          targetNode: sourceNode,
          targetPort: sourcePort,
          draftInsert: true,
          filterPlacement: 'source',
          filterFieldPointer
        }
      }
      return { ...outputInput, filterPlacement: 'source-copy', filterFieldPointer }
    }
  }

  // A detached response is an insertion draft. Its response connector is an
  // input on the left, so normalize both drag directions back to the same
  // draft -> response-hub action without persisting an invalid edge.
  if (
    outputInput &&
    isFlowDraftRoot(outputInput.targetNode, drafts) &&
    isFlowResponseHub(outputInput.sourceNode, outputInput.sourcePort) &&
    flowHubAcceptsResponse(outputInput.sourceNode, outputInput.sourcePort, outputInput.targetNode)
  ) {
    if (
      flowDraftFor(outputInput.sourceNode, drafts) === flowDraftFor(outputInput.targetNode, drafts)
    )
      return null
    return {
      sourceNode: outputInput.targetNode,
      sourcePort: outputInput.targetPort,
      targetNode: outputInput.sourceNode,
      targetPort: outputInput.sourcePort,
      draftInsert: true
    }
  }

  // Draft response nodes use the response hub as an insertion target. This is
  // the only intentional output-to-output pair; no such edge is persisted.
  if (first.connectionType === 'response' && second.connectionType === 'response') {
    // When both ends are detached membership outputs, insert the dragged
    // draft at the other end. A hub cannot consume its own draft.
    const forward = isFlowDraftRoot(firstNode, drafts) && isFlowResponseHub(secondNode, second)
    const sourceNode = forward ? firstNode : secondNode
    const targetNode = forward ? secondNode : firstNode
    const targetPort = forward ? second : first
    if (
      (forward ||
        (isFlowDraftRoot(sourceNode, drafts) && isFlowResponseHub(targetNode, targetPort))) &&
      flowHubAcceptsResponse(targetNode, targetPort, sourceNode)
    ) {
      if (flowDraftFor(targetNode, drafts) === flowDraftFor(sourceNode, drafts)) return null
      return {
        sourceNode,
        sourcePort: forward ? first : second,
        targetNode,
        targetPort,
        draftInsert: true
      }
    }
  }

  if (!outputInput) return null
  const { sourcePort, targetNode } = outputInput
  if (sourcePort.connectionType === 'group-add' || sourcePort.connectionType === 'group-remove') {
    return outputInput.targetPort.connectionType === 'group-target' &&
      targetNode.kind === 'group' &&
      targetNode.label !== 'Root components'
      ? outputInput
      : null
  }
  if (sourcePort.connectionType === 'response') {
    return isFlowResponseHub(outputInput.sourceNode, sourcePort) &&
      isFlowResponseInput(outputInput.targetNode, outputInput.targetPort) &&
      flowHubAcceptsResponse(outputInput.sourceNode, sourcePort, targetNode)
      ? outputInput
      : null
  }
  return sourcePort.connectionType === 'event-trigger' &&
    outputInput.targetPort.connectionType === 'event-trigger' &&
    (outputInput.targetNode.kind === 'event' || outputInput.targetNode.kind === 'group')
    ? outputInput
    : null
}
