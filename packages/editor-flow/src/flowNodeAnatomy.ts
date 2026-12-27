import { childPointer, decodePointerSegment } from '@salpland/json-source'
import { flowGraphIndex, flowOwningEvent } from './flowGraphIndex'
import type { FlowGraph, FlowGroup, FlowNode, FlowNodeKind, FlowPort } from './flowModel'
import { pushTo } from './pushTo'

/**
 * World-space metrics shared by geometry, layout and every renderer. Cards are
 * a header plus fixed-height rows, so a pin's anchor is always the center of
 * the row that shows it and wires can never drift from the dots they join.
 */
export const FLOW_METRICS = {
  headerHeight: 32,
  rowHeight: 24,
  bodyPadding: 6,
  groupWidth: 300,
  groupHeaderHeight: 36,
  groupPadding: 6,
  groupSectionHeight: 22,
  groupEmptyHeight: 36,
  componentRowHeight: 30,
  componentPinHeight: 20,
  groupFooterHeight: 30
} as const

export const FLOW_NODE_WIDTHS: Record<FlowNodeKind, number> = {
  event: 248,
  filter: 264,
  sequence: 248,
  randomize: 248,
  response: 248,
  raw: 220,
  permutation: 220,
  component: FLOW_METRICS.groupWidth - FLOW_METRICS.groupPadding * 2,
  group: FLOW_METRICS.groupWidth
}

export type FlowGroupOperation = 'add' | 'remove'

/** One component group named by an add/remove response, drawn as a chip on its owner. */
export type FlowGroupChip = {
  edgeId: string
  group: string
  groupId: string
  operation: FlowGroupOperation
  /** The add/remove value that names the group. */
  sourcePointer: string
  /** The event or step object that owns the add/remove response. */
  ownerPointer: string
}

export type FlowFieldType = 'number' | 'string' | 'boolean' | 'enum'

/** A scalar property edited directly on the canvas. */
export type FlowField = {
  name: string
  pointer: string
  value: unknown
  type: FlowFieldType
  options?: readonly string[]
}

export type FlowNodeRow =
  | { kind: 'pins'; key: string; input?: FlowPort; output?: FlowPort }
  | { kind: 'field'; key: string; field: FlowField }
  | {
      kind: 'step'
      key: string
      index: number
      pointer: string
      weight?: number
      output?: FlowPort
    }
  | {
      kind: 'groups'
      key: string
      ownerPointer: string
      operation: FlowGroupOperation
      chips: FlowGroupChip[]
      addable: boolean
    }

const FILTER_SUBJECTS = [
  'self',
  'other',
  'player',
  'target',
  'parent',
  'baby',
  'damager',
  'block',
  'item'
] as const
const FILTER_OPERATORS = ['equals', 'not', '==', '!=', '<', '<=', '>', '>='] as const
const RESPONSE_TARGETS = [
  'self',
  'target',
  'other',
  'player',
  'parent',
  'baby',
  'block',
  'damager',
  'item'
] as const
const MAX_RESPONSE_FIELDS = 4
const MAX_COMPONENT_FIELDS = 1

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parentPointer(pointer: string): string {
  return pointer.slice(0, pointer.lastIndexOf('/'))
}

function lastSegment(pointer: string): string {
  return decodePointerSegment(pointer.slice(pointer.lastIndexOf('/') + 1))
}

export function isFlowGroupPort(port: Pick<FlowPort, 'connectionType'>): boolean {
  return (
    port.connectionType === 'group-add' ||
    port.connectionType === 'group-remove' ||
    port.connectionType === 'group-target'
  )
}

function scalarType(value: unknown): FlowFieldType | null {
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'string') return 'string'
  return null
}

function field(base: string, name: string, value: unknown, options?: readonly string[]): FlowField {
  const type = options ? 'enum' : (scalarType(value) ?? 'string')
  return { name, pointer: childPointer(base, name), value, type, ...(options ? { options } : {}) }
}

function scalarFields(
  node: Pick<FlowNode, 'pointer' | 'value'>,
  limit: number,
  skip: ReadonlySet<string> = new Set()
): FlowField[] {
  if (!isRecord(node.value)) return []
  return Object.entries(node.value)
    .filter(([name, value]) => !skip.has(name) && scalarType(value))
    .slice(0, limit)
    .map(([name, value]) => field(node.pointer, name, value))
}

/** Inline properties for a card. Structure (filters, steps, events) stays on pins. */
function flowNodeFields(
  node: Pick<FlowNode, 'kind' | 'pointer' | 'value' | 'summary'>
): FlowField[] {
  if (node.kind === 'filter') {
    if (!isRecord(node.value) || typeof node.value.test !== 'string') return []
    const value = node.value
    return [
      field(node.pointer, 'subject', value.subject ?? 'self', FILTER_SUBJECTS),
      field(node.pointer, 'operator', value.operator ?? 'equals', FILTER_OPERATORS),
      ...('domain' in value ? [field(node.pointer, 'domain', value.domain)] : []),
      field(node.pointer, 'value', value.value)
    ]
  }
  if (node.kind !== 'response') return []
  if (node.summary === 'trigger')
    return isRecord(node.value)
      ? [field(node.pointer, 'target', node.value.target ?? 'self', RESPONSE_TARGETS)]
      : []
  return scalarFields(node, MAX_RESPONSE_FIELDS, new Set(['filters']))
}

/** The first scalar property, shown beside a component's name; the inspector has the rest. */
export function flowComponentFields(node: Pick<FlowNode, 'pointer' | 'value'>): FlowField[] {
  return scalarFields(node, MAX_COMPONENT_FIELDS)
}

/** Group chips on a node, keyed by the event or step pointer that owns them. */
function flowGroupChips(
  graph: FlowGraph,
  node: Pick<FlowNode, 'id'>
): Map<string, FlowGroupChip[]> {
  const index = flowGraphIndex(graph)
  const owners = new Map<string, FlowGroupChip[]>()
  for (const edge of index.edgesByNode.get(node.id) ?? []) {
    if (edge.from !== node.id || !edge.sourcePointer) continue
    if (edge.connectionType !== 'group-add' && edge.connectionType !== 'group-remove') continue
    const target = index.groups.get(edge.to)
    if (!target) continue
    const ownerPointer = parentPointer(edge.sourcePointer)
    const chip: FlowGroupChip = {
      edgeId: edge.id,
      group: lastSegment(target.pointer),
      groupId: target.id,
      operation: edge.connectionType === 'group-add' ? 'add' : 'remove',
      sourcePointer: edge.sourcePointer,
      ownerPointer
    }
    const list = owners.get(ownerPointer)
    if (list) list.push(chip)
    else owners.set(ownerPointer, [chip])
  }
  return owners
}

function groupRows(
  ownerPointer: string,
  chips: readonly FlowGroupChip[],
  addable: boolean,
  keepEmpty: boolean
): FlowNodeRow[] {
  const rows: FlowNodeRow[] = []
  for (const operation of ['add', 'remove'] as const) {
    const own = chips.filter(chip => chip.operation === operation)
    if (own.length)
      rows.push({
        kind: 'groups',
        key: `groups:${ownerPointer}:${operation}`,
        ownerPointer,
        operation,
        chips: own,
        addable: false
      })
  }
  if (!rows.length && keepEmpty)
    rows.push({
      kind: 'groups',
      key: `groups:${ownerPointer}:add`,
      ownerPointer,
      operation: 'add',
      chips: [],
      addable
    })
  const last = rows.at(-1)
  if (last?.kind === 'groups') last.addable = addable
  return rows
}

const rowCache = new WeakMap<FlowGraph, Map<string, FlowNodeRow[]>>()

/**
 * The ordered rows of a card. Geometry and renderers both read this list.
 * Rows are cached per immutable graph so unchanged cards keep row identity.
 */
export function flowNodeRows(graph: FlowGraph | undefined, node: FlowNode): FlowNodeRow[] {
  if (!graph) return buildRows(undefined, node)
  let cache = rowCache.get(graph)
  if (!cache) rowCache.set(graph, (cache = new Map()))
  const cached = cache.get(node.id)
  if (cached) return cached
  const rows = buildRows(graph, node)
  cache.set(node.id, rows)
  return rows
}

function buildRows(graph: FlowGraph | undefined, node: FlowNode): FlowNodeRow[] {
  const ports = node.ports ?? []
  const chips = graph ? flowGroupChips(graph, node) : new Map<string, FlowGroupChip[]>()
  const steps =
    (node.kind === 'sequence' || node.kind === 'randomize') && Array.isArray(node.value)
      ? node.value
      : []
  const stepPortIds = new Set<string>()
  const stepRows: FlowNodeRow[] = []
  const stepPointers = new Set<string>()
  steps.forEach((step, index) => {
    const pointer = `${node.pointer}/${index}`
    stepPointers.add(pointer)
    const filterPort = ports.find(
      port => port.direction === 'output' && port.pointer === `${pointer}/filters`
    )
    if (filterPort) stepPortIds.add(filterPort.id)
    stepRows.push({
      kind: 'step',
      key: `step:${index}`,
      index,
      pointer,
      ...(node.kind === 'randomize'
        ? { weight: isRecord(step) && typeof step.weight === 'number' ? step.weight : 1 }
        : {}),
      ...(filterPort ? { output: filterPort } : {})
    })
    stepRows.push(...groupRows(pointer, chips.get(pointer) ?? [], false, false))
  })
  const inputs = ports.filter(port => port.direction === 'input' && !isFlowGroupPort(port))
  const outputs = ports.filter(
    port => port.direction === 'output' && !isFlowGroupPort(port) && !stepPortIds.has(port.id)
  )
  const rows: FlowNodeRow[] = []
  for (let index = 0; index < Math.max(inputs.length, outputs.length); index++) {
    rows.push({
      kind: 'pins',
      key: `pins:${index}`,
      ...(inputs[index] ? { input: inputs[index] } : {}),
      ...(outputs[index] ? { output: outputs[index] } : {})
    })
  }
  for (const entry of flowNodeFields(node))
    rows.push({ kind: 'field', key: `field:${entry.name}`, field: entry })
  rows.push(...stepRows)
  const owner =
    node.kind === 'event'
      ? node.pointer
      : node.kind === 'filter'
        ? node.flowScopePointer
        : undefined
  if (owner) rows.push(...groupRows(owner, chips.get(owner) ?? [], true, node.kind === 'event'))
  for (const [pointer, list] of chips) {
    if (pointer !== owner && !stepPointers.has(pointer))
      rows.push(...groupRows(pointer, list, false, false))
  }
  if (!rows.length) rows.push({ kind: 'pins', key: 'pins:0' })
  return rows
}

export function flowComponentHeight(node: Pick<FlowNode, 'ports'>): number {
  const pins =
    node.ports?.filter(port => port.direction === 'output' && !isFlowGroupPort(port)).length ?? 0
  return FLOW_METRICS.componentRowHeight + pins * FLOW_METRICS.componentPinHeight
}

/** Shared card size for placement, hit testing, connectors and renderers. */
export function flowNodeSize(node: FlowNode, graph?: FlowGraph): { width: number; height: number } {
  if (node.kind === 'component')
    return { width: FLOW_NODE_WIDTHS.component, height: flowComponentHeight(node) }
  const rows = flowNodeRows(graph, node).length
  return {
    width: FLOW_NODE_WIDTHS[node.kind],
    height: FLOW_METRICS.headerHeight + FLOW_METRICS.bodyPadding * 2 + rows * FLOW_METRICS.rowHeight
  }
}

export type FlowGroupSection = { group?: FlowGroup; components: FlowNode[] }

/**
 * Components of a group card in display order. The root card shows its visual
 * categories as labeled sections instead of nested outlines.
 */
export function flowGroupSections(graph: FlowGraph, group: FlowGroup): FlowGroupSection[] {
  const index = flowGraphIndex(graph)
  const components: FlowNode[] = []
  for (let i = 0; i < group.nodeIds.length; i++) {
    const node = index.nodes.get(group.nodeIds[i]!)
    if (node?.kind === 'component' && node.groupId === group.id) components.push(node)
  }
  const categories = index.visualGroupsByParent.get(group.id) ?? []
  if (!categories.length) return [{ components }]
  const placed = new Set<string>()
  const sections: FlowGroupSection[] = []
  for (let i = 0; i < categories.length; i++) {
    const category = categories[i]!
    const categoryIds = new Set(category.nodeIds)
    const members: FlowNode[] = []
    for (let j = 0; j < components.length; j++) {
      const node = components[j]!
      if (categoryIds.has(node.id)) {
        members.push(node)
        placed.add(node.id)
      }
    }
    sections.push({ group: category, components: members })
  }
  const rest: FlowNode[] = []
  for (let i = 0; i < components.length; i++) {
    const node = components[i]!
    if (!placed.has(node.id)) rest.push(node)
  }
  return rest.length ? [{ components: rest }, ...sections] : sections
}

/** An event that adds or removes a group, shown as a back link on the group card. */
export type FlowGroupReference = {
  eventId: string
  event: string
  nodeId: string
  operation: FlowGroupOperation
}

const referenceCache = new WeakMap<FlowGraph, Map<string, FlowGroupReference[]>>()

/** Which events add or remove this group, in event order, without duplicates. */
export function flowGroupReferences(
  graph: FlowGraph,
  group: Pick<FlowGroup, 'id'>
): FlowGroupReference[] {
  let cache = referenceCache.get(graph)
  if (!cache) {
    cache = new Map()
    referenceCache.set(graph, cache)
    const seen = new Set<string>()
    for (const edge of graph.edges) {
      if (edge.connectionType !== 'group-add' && edge.connectionType !== 'group-remove') continue
      const event = flowOwningEvent(graph, edge.from)
      if (!event) continue
      const operation = edge.connectionType === 'group-add' ? 'add' : 'remove'
      const key = `${edge.to}\u0000${event.id}\u0000${operation}`
      if (seen.has(key)) continue
      seen.add(key)
      pushTo(cache, edge.to, {
        eventId: event.id,
        event: event.summary ?? event.label,
        nodeId: edge.from,
        operation
      })
    }
  }
  return cache.get(group.id) ?? []
}

export function flowGroupCardHeight(
  graph: FlowGraph,
  group: FlowGroup,
  collapsed = false,
  precomputedSections?: readonly FlowGroupSection[]
): number {
  if (collapsed) return FLOW_METRICS.groupHeaderHeight
  const sections = precomputedSections ?? flowGroupSections(graph, group)
  let body = 0
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]!
    if (section.group) body += FLOW_METRICS.groupSectionHeight
    for (let j = 0; j < section.components.length; j++) {
      body += flowComponentHeight(section.components[j]!)
    }
  }
  const footer = flowGroupReferences(graph, group).length ? FLOW_METRICS.groupFooterHeight : 0
  return (
    FLOW_METRICS.groupHeaderHeight +
    FLOW_METRICS.groupPadding * 2 +
    (body || FLOW_METRICS.groupEmptyHeight) +
    footer
  )
}

/** Readable label for a port: `triggers/0/event` becomes `triggers › event`. */
export function flowPortLabel(port: Pick<FlowPort, 'label' | 'kind'>): string {
  const label = port.label
    .replace(/\/\d+(?=\/|$)/g, '')
    .replace(/\/event$/, '')
    .replaceAll('/', ' › ')
    .replaceAll('_', ' ')
  return label || (port.kind === 'filter' ? 'filters' : 'event')
}
