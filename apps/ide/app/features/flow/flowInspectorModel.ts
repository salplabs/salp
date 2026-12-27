import {
  flowAncestors,
  flowDescendants,
  flowGraphIndex,
  flowNodeAt,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  isFlowResponseNode
} from '@salpland/editor-flow'

/** A clickable cross-reference shown in the inspector. */
export type FlowConnectionReference = {
  nodeId: string
  label: string
  detail: string
  icon: string
}

const ROOT_GROUP_LABEL = 'Root components'

/** The identifier a user recognizes for a node (event name, component id, filter test). */
export function flowNodeName(node: FlowNode | undefined): string {
  if (!node) return 'Unknown'
  if (node.kind === 'event') return node.summary ?? node.label
  if (node.kind === 'filter') return node.label
  if (node.kind === 'group') return node.label.replace(/^Group · /, '')
  return node.summary ?? node.label
}

function enclosingEvent(graph: FlowGraph, node: FlowNode): FlowNode | undefined {
  return node.kind === 'event'
    ? node
    : flowAncestors(graph, node.id).find(ancestor => ancestor.kind === 'event')
}

/** The component/response that writes an event-trigger edge, resolving inline condition gates. */
function triggerOwner(graph: FlowGraph, edge: FlowEdge): FlowConnectionReference | null {
  let source = flowNodeAt(graph, edge.from)
  if (source?.kind === 'filter' && source.parentId)
    source = flowNodeAt(graph, source.parentId) ?? source
  if (!source) return null
  const event = enclosingEvent(graph, source)
  return {
    nodeId: source.id,
    label: flowNodeName(source),
    detail: [edge.label, event && event.id !== source.id ? `in ${event.summary}` : '']
      .filter(Boolean)
      .join(' · '),
    icon: source.kind === 'component' ? 'i-lucide-box' : 'i-lucide-zap'
  }
}

/** Everything that raises an event, including triggers routed through its entry condition. */
export function flowEventTriggers(graph: FlowGraph, eventId: string): FlowConnectionReference[] {
  const entries = new Set([
    eventId,
    ...(flowGraphIndex(graph).children.get(eventId) ?? [])
      .filter(child => child.flowTargetId === eventId)
      .map(child => child.id)
  ])
  return graph.edges
    .filter(edge => edge.kind === 'event' && entries.has(edge.to))
    .flatMap(edge => triggerOwner(graph, edge) ?? [])
}

export function flowEventResponseCount(graph: FlowGraph, eventId: string): number {
  return flowDescendants(graph, eventId).filter(isFlowResponseNode).length
}

function isGroupChange(edge: FlowEdge): boolean {
  return edge.kind === 'reference' && (edge.label === 'add' || edge.label === 'remove')
}

/** Component groups an event adds or removes anywhere in its response tree. */
export function flowEventGroupChanges(
  graph: FlowGraph,
  eventId: string
): FlowConnectionReference[] {
  const owners = new Set([eventId, ...flowDescendants(graph, eventId).map(node => node.id)])
  return graph.edges
    .filter(edge => isGroupChange(edge) && owners.has(edge.from))
    .flatMap(edge => {
      const group = flowNodeAt(graph, edge.to)
      return group
        ? [
            {
              nodeId: group.id,
              label: flowNodeName(group),
              detail: edge.label!,
              icon: edge.label === 'add' ? 'i-lucide-circle-plus' : 'i-lucide-circle-minus'
            }
          ]
        : []
    })
}

/** Events that add or remove a component group. */
export function flowGroupReferences(graph: FlowGraph, groupId: string): FlowConnectionReference[] {
  return graph.edges
    .filter(edge => isGroupChange(edge) && edge.to === groupId)
    .flatMap(edge => {
      const owner = flowNodeAt(graph, edge.from)
      if (!owner) return []
      const event = enclosingEvent(graph, owner) ?? owner
      return [
        {
          nodeId: event.id,
          label: flowNodeName(event),
          detail: edge.label ?? '',
          icon: edge.label === 'remove' ? 'i-lucide-circle-minus' : 'i-lucide-circle-plus'
        }
      ]
    })
}

export function flowGroupComponentCount(graph: FlowGraph, groupId: string): number {
  const { groups, nodes } = flowGraphIndex(graph)
  return groups.get(groupId)?.nodeIds.filter(id => nodes.get(id)?.kind === 'component').length ?? 0
}

export function flowEntityStats(graph: FlowGraph, draftCount: number) {
  return {
    components: graph.nodes.filter(node => node.kind === 'component').length,
    groups: graph.groups.filter(group => !group.visualOnly && group.label !== ROOT_GROUP_LABEL)
      .length,
    events: graph.nodes.filter(node => node.kind === 'event').length,
    drafts: draftCount
  }
}
