import type { FlowDraftNode, FlowNode } from './flowModel'
import { FLOW_LAYOUT_VERSION, parseFlowLayoutDocument, type FlowLayout } from './flowLayouts'

const FLOW_RESPONSE_NODE_KINDS = new Set<FlowNode['kind']>([
  'response',
  'filter',
  'sequence',
  'randomize'
])

export type FlowLocalState = {
  draftNodes: FlowDraftNode[]
  layout: FlowLayout
  selectedNodeId: string | null
  selectedNodeIds: string[]
  selectedGroupId: string | null
  selectedEdgeId: string | null
}

export function isFlowResponseNode(node: FlowNode | undefined): node is FlowNode {
  return Boolean(node && FLOW_RESPONSE_NODE_KINDS.has(node.kind))
}

/** Restore a layout draft previously stashed on the pane view-state. */
export function readViewStateLayout(value: unknown, key: string): FlowLayout | undefined {
  if (!value || typeof value !== 'object') return undefined
  const draft = value as Record<string, unknown>
  if (draft.key !== key || !draft.layout || typeof draft.layout !== 'object') return undefined
  try {
    return parseFlowLayoutDocument(
      JSON.stringify({ version: FLOW_LAYOUT_VERSION, layouts: { [key]: draft.layout } })
    ).layouts[key]
  } catch {
    return undefined
  }
}
