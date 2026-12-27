import { flowFilterDetails, flowFilterLabel } from './flowFilterCatalog'
import { decodePointerSegment, escapePointerSegment, readableName } from '@salpland/json-source'
import { flowComponentCategory, flowComponentCategoryLabel } from './flowLibrary'
import { flowGraphIndex } from './flowGraphIndex'
import { pushTo } from './pushTo'

export type FlowNodeKind =
  | 'group'
  | 'component'
  | 'permutation'
  | 'event'
  | 'filter'
  | 'sequence'
  | 'randomize'
  | 'response'
  | 'raw'

export type FlowEdgeKind = 'contains' | 'control' | 'reference' | 'event'

export type FlowPortKind =
  | 'event-response'
  | 'trigger'
  | 'response'
  | 'group'
  | 'group-add'
  | 'group-remove'
  | 'filter'

export type FlowConnectionType =
  | 'response'
  | 'event-trigger'
  | 'group-add'
  | 'group-remove'
  | 'group-target'
  | 'filter-flow'

export type FlowPortMultiplicity = 'one' | 'many'

export type FlowPort = {
  id: string
  nodeId: string
  pointer: string
  label: string
  direction: 'input' | 'output'
  kind: FlowPortKind
  connectionType: FlowConnectionType
  multiplicity: FlowPortMultiplicity
  operation?: 'add' | 'remove'
  ownerPointer?: string
  ownerKind?: 'event' | 'sequence' | 'randomize'
  /** Exact condition field associated with an event response. */
  filterPointer?: string
}

export type FlowEventPortDefinition = {
  filterPointer?: string
  pointer: string
  label: string
  kind: FlowPortKind
}

export type FlowNode = {
  id: string
  kind: FlowNodeKind
  label: string
  pointer: string
  parentId?: string
  groupId?: string
  value: unknown
  summary?: string
  details?: Array<{ label: string; value: string }>
  /** Inline condition outlet; distinct from logical group membership. */
  flowTargetId?: string
  flowEventPointer?: string
  flowScopePointer?: string
  ports?: FlowPort[]
  x: number
  y: number
  color: string
}

export type FlowEdge = {
  id: string
  from: string
  to: string
  kind: FlowEdgeKind
  label?: string
  fromPort?: string
  toPort?: string
  /** Exact JSON pointer used for a group reference or response mutation. */
  sourcePointer?: string
  connectionType?: FlowConnectionType
  /** Shared response step metadata (all edges in a randomize branch share it). */
  data?: { weight?: number }
  dataPointer?: string
  filterPointer?: string
}

export type FlowDraftNode = {
  id: string
  name: string
  label: string
  value: unknown
}

export type FlowGroup = {
  id: string
  label: string
  pointer: string
  nodeIds: string[]
  x: number
  y: number
  /** A visual category, not a Bedrock component_groups entry. */
  visualOnly?: boolean
  /** Visual parent used to move nested groups together. */
  parentGroupId?: string
}

export type FlowGraph = {
  nodes: FlowNode[]
  edges: FlowEdge[]
  groups: FlowGroup[]
  rootPointer: string
  errors: string[]
}

const COLORS: Record<FlowNodeKind, string> = {
  group: '#8b5cf6',
  component: '#0ea5e9',
  permutation: '#f59e0b',
  event: '#ec4899',
  filter: '#14b8a6',
  sequence: '#6366f1',
  randomize: '#f97316',
  response: '#22c55e',
  raw: '#64748b'
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function pointer(base: string, segment: string | number): string {
  return `${base}/${escapePointerSegment(String(segment))}`
}

function nodeId(kind: FlowNodeKind, valuePointer: string): string {
  return `${kind}:${valuePointer || '/'}`
}

function responseLabel(key: string, value: unknown): string {
  if (key === 'add' || key === 'remove') {
    const names = componentGroupReferences(value).join(', ') || String(value)
    return `${readableName(key)} ${names}`
  }
  return readableName(key)
}

/** Bedrock uses both shorthand arrays and response objects for group changes. */
function componentGroupReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(componentGroupReferences)
  if (typeof value === 'string') return [value]
  if (!isRecord(value)) return []

  const groups = value.component_groups ?? value.groups
  if (Array.isArray(groups))
    return groups.filter((group): group is string => typeof group === 'string')
  return typeof groups === 'string' ? [groups] : []
}

function flowNodeFor(
  kind: FlowNodeKind,
  label: string,
  valuePointer: string,
  value: unknown,
  options: Pick<FlowNode, 'x' | 'y'> &
    Partial<Pick<FlowNode, 'parentId' | 'groupId' | 'summary' | 'ports'>>
): FlowNode {
  return {
    id: nodeId(kind, valuePointer),
    kind,
    label,
    pointer: valuePointer,
    value,
    color: COLORS[kind],
    ...(kind === 'filter' ? { details: flowFilterDetails(value) } : {}),
    ...options,
    ...(kind === 'filter'
      ? {
          ports: [
            ...(options.ports ?? []).map(port =>
              port.direction === 'input'
                ? {
                    ...port,
                    kind: 'filter' as const,
                    connectionType: 'event-trigger' as const,
                    label: 'In'
                  }
                : port
            ),
            {
              id: `port:${valuePointer}:event-output`,
              nodeId: nodeId(kind, valuePointer),
              pointer: valuePointer,
              label: 'Out',
              direction: 'output' as const,
              kind: 'filter' as const,
              connectionType: 'event-trigger' as const,
              multiplicity: 'one' as const
            }
          ]
        }
      : {})
  }
}

/**
 * Convert a Bedrock entity document into a stable, pointer-addressed Flow
 * graph. Layout is deliberately applied by the caller so this function stays
 * deterministic and easy to test.
 */
export type FlowGraphOptions = {
  componentEventPorts?: ReadonlyMap<string, readonly FlowEventPortDefinition[]>
  draftNodes?: readonly FlowDraftNode[]
}

function valueAtPointer(value: unknown, valuePointer: string): unknown {
  let current = value
  for (const segment of valuePointer.split('/').slice(1)) {
    if (!isRecord(current) && !Array.isArray(current)) return undefined
    const key = decodePointerSegment(segment)
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function eventNameFromResponse(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (isRecord(value) && typeof value.event === 'string') return value.event
  return null
}

/** Keys inside a response value that are graph structure rather than properties. */
const NESTED_RESPONSE_KEYS = new Set(['filters', 'sequence', 'randomize'])

/** An array of step objects (`sequence`, `randomize`, `first_valid`, …) whose keys are responses. */
function isStepList(value: unknown): boolean {
  return Array.isArray(value) && value.some(isRecord)
}

/**
 * Whether a response value contains further graph nodes: conditions, nested
 * containers, or a list of response steps. Everything else in a response is
 * a property edited in the inspector, so no response names are hardcoded.
 */
function hasNestedResponseChildren(value: unknown): boolean {
  if (isStepList(value)) return true
  return isRecord(value) && Object.keys(value).some(key => NESTED_RESPONSE_KEYS.has(key))
}

export function buildFlowGraph(value: unknown, options: FlowGraphOptions = {}): FlowGraph {
  const root =
    isRecord(value) && isRecord(value['minecraft:entity'])
      ? (value['minecraft:entity'] as JsonRecord)
      : isRecord(value)
        ? value
        : null
  const rootPointer = root === value ? '' : '/minecraft:entity'
  if (!root)
    return {
      nodes: [],
      edges: [],
      groups: [],
      rootPointer,
      errors: ['Entity document must contain an object.']
    }

  const nodes: FlowNode[] = []
  const edges: FlowEdge[] = []
  const groups: FlowGroup[] = []
  const nodesById = new Map<string, FlowNode>()
  const addNode = (node: FlowNode) => {
    nodes.push(node)
    nodesById.set(node.id, node)
    return node
  }
  const addEdge = (
    from: FlowNode | string,
    to: FlowNode | string,
    kind: FlowEdgeKind,
    label?: string,
    ports?: Pick<
      FlowEdge,
      | 'fromPort'
      | 'toPort'
      | 'sourcePointer'
      | 'connectionType'
      | 'data'
      | 'dataPointer'
      | 'filterPointer'
    >
  ) => {
    const fromId = typeof from === 'string' ? from : from.id
    const toId = typeof to === 'string' ? to : to.id
    edges.push({
      id: `${fromId}->${toId}:${kind}:${ports?.sourcePointer ?? ports?.fromPort ?? ''}`,
      from: fromId,
      to: toId,
      kind,
      ...(label ? { label } : {}),
      ...ports
    })
  }

  const componentsPointer = pointer(rootPointer, 'components')
  const rootGroup = addNode(
    flowNodeFor('group', 'Root components', componentsPointer, root.components ?? {}, {
      x: 80,
      y: 80
    })
  )
  groups.push({
    id: rootGroup.id,
    label: rootGroup.label,
    pointer: rootGroup.pointer,
    nodeIds: [],
    x: rootGroup.x,
    y: rootGroup.y
  })

  const addComponents = (
    components: unknown,
    componentsPath: string,
    group: FlowGroup,
    xOffset: number,
    yOffset: number
  ) => {
    if (!isRecord(components)) return
    let index = 0
    for (const [name, componentValue] of Object.entries(components)) {
      const component = addNode(
        flowNodeFor(
          'component',
          readableName(name),
          pointer(componentsPath, name),
          componentValue,
          {
            parentId: group.id,
            groupId: group.id,
            summary: name,
            ports: (options.componentEventPorts?.get(pointer(componentsPath, name)) ?? []).map(
              port => ({
                ...port,
                label:
                  port.kind === 'filter'
                    ? port.pointer.slice(pointer(componentsPath, name).length + 1)
                    : port.label,
                id: `port:${port.pointer}`,
                nodeId: nodeId('component', pointer(componentsPath, name)),
                direction: 'output' as const,
                connectionType:
                  port.kind === 'filter' ? ('response' as const) : ('event-trigger' as const),
                multiplicity: 'one' as const
              })
            ),
            x: xOffset + (index % 4) * 180,
            y: yOffset + Math.floor(index / 4) * 100
          }
        )
      )
      group.nodeIds.push(component.id)
      addComponentFilters(component, componentValue, component.pointer, group)
      addEdge(group.id, component, 'contains')
      index++
    }
  }

  function addComponentFilters(
    component: FlowNode,
    value: unknown,
    path: string,
    group: FlowGroup
  ) {
    if (Array.isArray(value)) {
      value.forEach((item, index) =>
        addComponentFilters(component, item, pointer(path, index), group)
      )
      return
    }
    if (!isRecord(value)) return
    for (const [name, child] of Object.entries(value)) {
      const childPath = pointer(path, name)
      if (name === 'filters' || name.endsWith('_filters')) {
        const portId = `port:${childPath}`
        if (!component.ports?.some(port => port.id === portId)) {
          component.ports = [
            ...(component.ports ?? []),
            {
              id: portId,
              nodeId: component.id,
              pointer: childPath,
              label: childPath.slice(component.pointer.length + 1),
              direction: 'output',
              kind: 'filter',
              connectionType: 'response',
              multiplicity: 'one'
            }
          ]
        }
        const filter = addNode(
          flowNodeFor('filter', flowFilterLabel(child), childPath, child, {
            parentId: component.id,
            groupId: group.id,
            summary: 'filters',
            x: component.x + 220,
            y: component.y + group.nodeIds.length * 14,
            ports: [
              {
                id: `port:${childPath}:response-input`,
                nodeId: nodeId('filter', childPath),
                pointer: childPath,
                label: 'Filters',
                direction: 'input',
                kind: 'response',
                connectionType: 'response',
                multiplicity: 'one'
              }
            ]
          })
        )
        group.nodeIds.push(filter.id)
        addFilterChildren(filter, group)
        addEdge(component, filter, 'reference', 'filters', {
          fromPort: portId,
          toPort: filter.ports![0]!.id,
          sourcePointer: childPath,
          connectionType: 'response'
        })
      } else addComponentFilters(component, child, childPath, group)
    }
  }

  addComponents(root.components, componentsPointer, groups[0]!, 100, 150)

  // Keep Bedrock's source structure untouched while giving large root
  // component lists useful visual lanes. These are deliberately not source
  // groups: moving a component into one must not rewrite component_groups.
  // Component filter trees hang below their component and share its category.
  type ComponentCategory = ReturnType<typeof flowComponentCategory>
  const categoryOf = new Map<string, ComponentCategory>()
  for (const node of nodes)
    if (node.kind === 'component' && node.groupId === rootGroup.id)
      categoryOf.set(node.id, flowComponentCategory(node.summary ?? ''))
  const categorized = new Map<ComponentCategory, string[]>()
  for (const node of nodes) {
    let owner: string | undefined = node.id
    const seen = new Set<string>()
    while (owner && !categoryOf.has(owner) && !seen.has(owner)) {
      seen.add(owner)
      owner = nodesById.get(owner)?.parentId
    }
    const category = owner && categoryOf.get(owner)
    if (category) pushTo(categorized, category, node.id)
  }
  for (const category of ['navigation', 'behavior', 'components'] as const) {
    const nodeIds = categorized.get(category)
    if (!nodeIds?.length) continue
    groups.push({
      id: `visual:${rootGroup.id}:${category}`,
      label:
        category === 'components'
          ? flowComponentCategoryLabel(category)
          : `${flowComponentCategoryLabel(category)} components`,
      pointer: `visual:${componentsPointer}/${category}`,
      nodeIds,
      x: rootGroup.x,
      y: rootGroup.y,
      visualOnly: true,
      parentGroupId: rootGroup.id
    })
  }

  const componentGroups = isRecord(root.component_groups) ? root.component_groups : {}
  const componentGroupsByName = new Map<string, FlowGroup>()
  let groupIndex = 0
  for (const [name, groupValue] of Object.entries(componentGroups)) {
    const groupPath = pointer(pointer(rootPointer, 'component_groups'), name)
    const group = addNode(
      flowNodeFor('group', `Group · ${name}`, groupPath, groupValue, {
        x: 80 + (groupIndex % 2) * 440,
        y: 420 + Math.floor(groupIndex / 2) * 300,
        ports: [
          {
            id: `port:${groupPath}:input`,
            nodeId: nodeId('group', groupPath),
            pointer: groupPath,
            label: 'Component group',
            direction: 'input',
            kind: 'group',
            connectionType: 'group-target',
            multiplicity: 'many'
          }
        ]
      })
    )
    const flowGroup: FlowGroup = {
      id: group.id,
      label: group.label,
      pointer: group.pointer,
      nodeIds: [],
      x: group.x,
      y: group.y
    }
    groups.push(flowGroup)
    componentGroupsByName.set(name, flowGroup)
    addComponents(groupValue, groupPath, flowGroup, group.x + 20, group.y + 70)
    groupIndex++
  }

  const addEventValue = (
    eventValue: unknown,
    eventPath: string,
    parent: FlowNode,
    depth: number,
    index: number
  ) => {
    if (Array.isArray(eventValue)) {
      eventValue.forEach((child, childIndex) => {
        if ((parent.kind === 'sequence' || parent.kind === 'randomize') && isRecord(child)) {
          addFilterPort(
            parent,
            pointer(pointer(eventPath, childIndex), 'filters'),
            `Step ${childIndex + 1} filters`
          )
        }
        addEventValue(child, pointer(eventPath, childIndex), parent, depth, childIndex)
      })
      if (parent.kind === 'sequence' || parent.kind === 'randomize') {
        for (const operation of ['add', 'remove'] as const) {
          if (!parent.ports?.some(port => port.operation === operation))
            addGroupConnectionPorts(parent, operation, undefined, parent.pointer)
        }
      }
      return
    }
    if (!isRecord(eventValue)) {
      const raw = addNode(
        flowNodeFor('raw', String(eventValue), eventPath, eventValue, {
          parentId: parent.id,
          x: parent.x + 220,
          y: parent.y + index * 74
        })
      )
      addEdge(parent, raw, 'control')
      return
    }

    let childIndex = 0
    for (const [key, childValue] of Object.entries(eventValue)) {
      const childPath = pointer(eventPath, key)
      // Branch metadata belongs to its connections, not a response node.
      if (key === 'weight' && parent.kind === 'randomize') continue
      if (key === 'add' || key === 'remove') {
        addGroupConnectionPorts(parent, key, childValue, childPath)
        childIndex++
        continue
      }
      // Keys of an event or of a step are responses; inside a response value
      // only conditions and containers are structure, the rest are properties.
      const inStep =
        parent.kind === 'event' ||
        parent.kind === 'sequence' ||
        parent.kind === 'randomize' ||
        isStepList(parent.value)
      if (!inStep && !NESTED_RESPONSE_KEYS.has(key)) continue
      const isEventResponse = inStep
      const kind: FlowNodeKind =
        key === 'filters'
          ? 'filter'
          : key === 'sequence'
            ? 'sequence'
            : key === 'randomize'
              ? 'randomize'
              : isEventResponse
                ? 'response'
                : 'raw'
      const responsePorts: FlowPort[] = []
      const isResponseNode =
        kind === 'response' || kind === 'filter' || kind === 'sequence' || kind === 'randomize'
      if (isResponseNode) {
        if (key === 'trigger') {
          responsePorts.push({
            id: `port:${childPath}:trigger`,
            nodeId: nodeId(kind, childPath),
            pointer: childPath,
            filterPointer:
              isRecord(childValue) && 'filters' in childValue
                ? pointer(childPath, 'filters')
                : parent.kind === 'sequence' || parent.kind === 'randomize'
                  ? pointer(eventPath, 'filters')
                  : pointer(childPath, 'filters'),
            label: 'Trigger event',
            direction: 'output',
            kind: 'trigger',
            connectionType: 'event-trigger',
            multiplicity: 'one'
          })
        }
        responsePorts.push({
          id: `port:${childPath}:response-input`,
          nodeId: nodeId(kind, childPath),
          pointer: childPath,
          label: 'Response',
          direction: 'input',
          kind: 'response',
          connectionType: 'response',
          multiplicity: 'one'
        })
        if ((kind === 'response' || kind === 'filter') && hasNestedResponseChildren(childValue)) {
          responsePorts.push({
            id: `port:${childPath}:response-output`,
            nodeId: nodeId(kind, childPath),
            pointer: childPath,
            label: 'Responses',
            direction: 'output',
            kind: 'response',
            connectionType: 'response',
            multiplicity: 'many'
          })
        }
      }
      if (kind === 'sequence' || kind === 'randomize') {
        responsePorts.push({
          id: `port:${childPath}:responses`,
          nodeId: nodeId(kind, childPath),
          pointer: childPath,
          label: 'Responses',
          direction: 'output',
          kind: 'response',
          connectionType: 'response',
          multiplicity: 'many'
        })
      }
      const child = addNode(
        flowNodeFor(
          kind,
          kind === 'filter' ? flowFilterLabel(childValue) : responseLabel(key, childValue),
          childPath,
          childValue,
          {
            parentId: parent.id,
            x: parent.x + 220 + depth * 210,
            y: parent.y + childIndex * 78,
            summary: key,
            ports: responsePorts.length ? responsePorts : undefined
          }
        )
      )
      if (isResponseNode) {
        const parentResponsePort =
          parent.ports?.find(
            port => key === 'filters' && port.kind === 'filter' && port.pointer === childPath
          ) ??
          parent.ports?.find(
            port =>
              port.connectionType === 'response' &&
              port.direction === 'output' &&
              port.kind !== 'filter'
          )
        const childResponsePort = child.ports?.find(port => port.direction === 'input')
        addEdge(parent, child, 'reference', key, {
          ...(parentResponsePort ? { fromPort: parentResponsePort.id } : {}),
          ...(childResponsePort ? { toPort: childResponsePort.id } : {}),
          sourcePointer: childPath,
          connectionType: 'response',
          ...branchData(parent, eventPath, eventValue)
        })
      } else addEdge(parent, child, 'control', key)
      if (kind === 'filter') addFilterChildren(child)
      // A response payload is edited as properties; only response containers
      // produce further graph nodes.
      if (kind === 'sequence' || kind === 'randomize' || hasNestedResponseChildren(childValue))
        addEventValue(childValue, childPath, child, depth + 1, 0)
      childIndex++
    }
    if (parent.kind === 'sequence' || parent.kind === 'randomize') {
      for (const operation of ['add', 'remove'] as const) {
        if (!parent.ports?.some(port => port.operation === operation))
          addGroupConnectionPorts(parent, operation, undefined, parent.pointer)
      }
    }
  }

  function addFilterChildren(parent: FlowNode, group?: FlowGroup) {
    if (!isRecord(parent.value)) return
    for (const key of ['all_of', 'any_of', 'none_of']) {
      const children = parent.value[key]
      if (!Array.isArray(children)) continue
      const arrayPointer = pointer(parent.pointer, key)
      parent.ports = [
        ...(parent.ports ?? []),
        {
          id: `port:${arrayPointer}`,
          nodeId: parent.id,
          pointer: arrayPointer,
          label: flowFilterLabel({ [key]: [] }),
          direction: 'output',
          kind: 'filter',
          connectionType: 'response',
          multiplicity: 'many'
        }
      ]
      children.forEach((value, index) => {
        const childPath = pointer(arrayPointer, index)
        const child = addNode(
          flowNodeFor('filter', flowFilterLabel(value), childPath, value, {
            parentId: parent.id,
            groupId: parent.groupId,
            summary: 'filters',
            x: parent.x + 220,
            y: parent.y + index * 90,
            ports: [
              {
                id: `port:${childPath}:response-input`,
                nodeId: nodeId('filter', childPath),
                pointer: childPath,
                label: 'Filter',
                direction: 'input',
                kind: 'response',
                connectionType: 'response',
                multiplicity: 'one'
              }
            ]
          })
        )
        // Group members contribute a condition to their parent, not an event flow.
        child.ports = child.ports?.filter(port => port.id !== `port:${childPath}:event-output`)
        group?.nodeIds.push(child.id)
        addEdge(parent, child, 'reference', key, {
          fromPort: `port:${arrayPointer}`,
          toPort: child.ports![0]!.id,
          sourcePointer: childPath,
          connectionType: 'response'
        })
        addFilterChildren(child, group)
      })
    }
  }

  function addFilterPort(owner: FlowNode, filterPointer: string, label = 'Filters') {
    owner.ports = [
      ...(owner.ports ?? []),
      {
        id: `port:${filterPointer}`,
        nodeId: owner.id,
        pointer: filterPointer,
        label,
        direction: 'output',
        kind: 'filter',
        connectionType: 'response',
        multiplicity: 'one'
      }
    ]
  }

  function branchData(
    parent: FlowNode,
    stepPointer: string,
    step: unknown
  ): Pick<FlowEdge, 'data' | 'dataPointer' | 'filterPointer'> {
    if (parent.kind !== 'randomize' || !isRecord(step)) return {}
    return {
      dataPointer: stepPointer,
      data: { weight: typeof step.weight === 'number' ? step.weight : undefined }
    }
  }

  function addGroupConnectionPorts(
    parent: FlowNode,
    operation: 'add' | 'remove',
    responseValue: unknown,
    responsePointer: string
  ) {
    const existing = componentGroupReferences(responseValue)
    const ownerKind =
      parent.kind === 'event' || parent.kind === 'sequence' || parent.kind === 'randomize'
        ? parent.kind
        : undefined
    const port: FlowPort = {
      id: `port:${parent.id}:${operation}`,
      nodeId: parent.id,
      pointer: parent.pointer,
      label: operation,
      direction: 'output',
      kind: operation === 'add' ? 'group-add' : 'group-remove',
      connectionType: operation === 'add' ? 'group-add' : 'group-remove',
      multiplicity: 'many',
      operation,
      ownerPointer: parent.pointer,
      ownerKind
    }
    if (!parent.ports?.some(candidate => candidate.id === port.id)) {
      parent.ports = [...(parent.ports ?? []), port]
    }
    const stepPointer = responsePointer.slice(0, responsePointer.lastIndexOf('/'))
    const branch = existing.length
      ? branchData(parent, stepPointer, valueAtPointer(value, stepPointer))
      : {}
    for (const groupName of existing) {
      const target = componentGroupsByName.get(groupName)
      if (target)
        addEdge(parent, target.id, 'reference', operation, {
          fromPort: port.id,
          toPort: targetNodeInputPort(target).id,
          sourcePointer: responsePointer,
          connectionType: port.connectionType,
          ...branch
        })
    }
  }

  function targetNodeInputPort(group: FlowGroup): FlowPort {
    return (
      nodesById.get(group.id)?.ports?.find(port => port.direction === 'input') ?? {
        id: `port:${group.id}:input`,
        nodeId: group.id,
        pointer: group.pointer,
        label: 'Component group',
        direction: 'input',
        kind: 'group',
        connectionType: 'group-target',
        multiplicity: 'many'
      }
    )
  }

  const events = isRecord(root.events) ? root.events : {}
  let eventIndex = 0
  for (const [name, eventValue] of Object.entries(events)) {
    const eventPath = pointer(pointer(rootPointer, 'events'), name)
    const event = addNode(
      flowNodeFor('event', 'Event', eventPath, eventValue, {
        x: 980,
        y: 80 + eventIndex * 220,
        summary: name,
        ports: [
          {
            id: `port:${eventPath}:input`,
            nodeId: nodeId('event', eventPath),
            pointer: eventPath,
            label: 'Event entry',
            direction: 'input',
            kind: 'trigger',
            connectionType: 'event-trigger',
            multiplicity: 'many'
          },
          {
            id: `port:${eventPath}:responses`,
            nodeId: nodeId('event', eventPath),
            pointer: eventPath,
            label: 'Responses',
            direction: 'output',
            kind: 'response',
            connectionType: 'response',
            multiplicity: 'many'
          }
        ]
      })
    )
    addFilterPort(event, pointer(eventPath, 'filters'))
    addEventValue(eventValue, eventPath, event, 0, 0)
    for (const operation of ['add', 'remove'] as const) {
      if (!event.ports?.some(port => port.operation === operation))
        addGroupConnectionPorts(event, operation, undefined, eventPath)
    }
    eventIndex++
  }

  const eventNodes = new Map(
    nodes.filter(node => node.kind === 'event' && node.summary).map(node => [node.summary!, node])
  )
  const filtersByPointer = new Map<string, FlowNode>()
  const containersByPointer = new Map<string, FlowNode>()
  for (const node of nodes) {
    if (node.kind === 'filter' && !filtersByPointer.has(node.pointer))
      filtersByPointer.set(node.pointer, node)
    if (
      (node.kind === 'sequence' || node.kind === 'randomize') &&
      !containersByPointer.has(node.pointer)
    )
      containersByPointer.set(node.pointer, node)
  }
  // Gates are put in front of what they condition by rewiring edges. Look edges
  // up by endpoint and drop the replaced ones together at the end.
  const responsesTo = new Map<string, FlowEdge[]>()
  for (const edge of edges)
    if (edge.connectionType === 'response') pushTo(responsesTo, edge.to, edge)
  const replaced = new Set<FlowEdge>()
  /** The first live response edge into `gate`. */
  const responseInto = (gate: FlowNode, from?: FlowNode) =>
    responsesTo
      .get(gate.id)
      ?.find(
        edge =>
          edge.connectionType === 'response' &&
          !replaced.has(edge) &&
          (!from || edge.from === from.id)
      )

  const entries = new Map<string, FlowNode>()
  for (const event of eventNodes.values()) {
    const gate = filtersByPointer.get(`${event.pointer}/filters`)
    if (!gate) {
      entries.set(event.id, event)
      continue
    }
    gate.flowTargetId = event.id
    const input = gate.ports?.find(port => port.direction === 'input')
    const output = gate.ports?.find(port => port.id === `port:${gate.pointer}:event-output`)
    if (input) {
      input.multiplicity = 'many'
      input.ownerKind = 'event'
      input.ownerPointer = event.pointer
    }
    if (output) {
      output.pointer = event.pointer
      output.ownerKind = 'event'
      output.ownerPointer = event.pointer
    }
    const previous = responseInto(gate, event)
    if (previous) replaced.add(previous)
    event.ports = event.ports?.filter(port => port.pointer !== gate.pointer)
    addEdge(gate, event, 'reference', 'filters', {
      fromPort: output?.id,
      toPort: event.ports?.find(port => port.direction === 'input')?.id,
      sourcePointer: gate.pointer,
      filterPointer: gate.pointer,
      connectionType: 'filter-flow'
    })
    entries.set(event.id, gate)
  }

  // A step condition gates every response in that step, including group
  // changes. Put it before the branch, rather than implying it only gates a trigger.
  const stepEdges = new Map<string, FlowEdge[]>()
  for (const edge of edges) {
    const container = nodesById.get(edge.from)
    if (container?.kind !== 'sequence' && container?.kind !== 'randomize') continue
    const prefix = `${container.pointer}/`
    if (!edge.sourcePointer?.startsWith(prefix)) continue
    const stepEnd = edge.sourcePointer.indexOf('/', prefix.length)
    if (stepEnd >= 0) pushTo(stepEdges, edge.sourcePointer.slice(0, stepEnd), edge)
  }
  for (const gate of nodes.filter(node => node.kind === 'filter')) {
    const step = gate.pointer.slice(0, gate.pointer.lastIndexOf('/'))
    const array = step.slice(0, step.lastIndexOf('/'))
    const container = containersByPointer.get(array)
    if (!container || !/^\d+$/.test(step.slice(step.lastIndexOf('/') + 1))) continue
    gate.flowScopePointer = step
    const output = gate.ports?.find(port => port.id === `port:${gate.pointer}:event-output`)
    if (!output) continue
    output.connectionType = 'response'
    output.kind = 'response'
    output.pointer = step
    output.label = 'Out'
    output.multiplicity = 'many'
    output.ownerKind = 'event'
    output.ownerPointer = step
    const incoming = responseInto(gate)
    if (incoming) {
      incoming.fromPort = container.ports?.find(
        port => port.direction === 'output' && port.kind === 'response'
      )?.id
      incoming.connectionType = 'filter-flow'
      incoming.filterPointer = gate.pointer
    }
    container.ports = container.ports?.filter(port => port.pointer !== gate.pointer)
    for (const edge of stepEdges.get(step) ?? []) {
      if (edge.from !== container.id || edge.to === gate.id) continue
      edge.from = gate.id
      if (edge.connectionType === 'group-add' || edge.connectionType === 'group-remove') {
        const operation = edge.connectionType === 'group-add' ? 'add' : 'remove'
        const portId = `port:${gate.id}:${operation}`
        if (!gate.ports?.some(port => port.id === portId))
          gate.ports = [
            ...(gate.ports ?? []),
            {
              id: portId,
              nodeId: gate.id,
              pointer: step,
              label: operation,
              direction: 'output',
              kind: edge.connectionType,
              connectionType: edge.connectionType,
              multiplicity: 'many',
              operation,
              ownerKind: 'event',
              ownerPointer: step
            }
          ]
        edge.fromPort = portId
      } else {
        edge.fromPort = output.id
        const child = nodesById.get(edge.to)
        if (child) child.parentId = gate.id
      }
      edge.id = `${edge.from}->${edge.to}:${edge.kind}:${edge.sourcePointer ?? ''}`
    }
  }

  // Recover explicit component event definitions even before schema enrichment.
  for (const gate of nodes.filter(node => node.kind === 'filter' && node.groupId)) {
    const parent = gate.parentId ? nodesById.get(gate.parentId) : undefined
    const source = parent?.kind === 'component' ? parent : undefined
    const ownerPointer = gate.pointer.slice(0, gate.pointer.lastIndexOf('/'))
    const owner = valueAtPointer(value, ownerPointer)
    if (!source || !isRecord(owner) || typeof owner.event !== 'string') continue
    if (
      !source.ports?.some(
        port =>
          port.connectionType === 'event-trigger' &&
          (port.pointer === ownerPointer || port.pointer === `${ownerPointer}/event`)
      )
    ) {
      source.ports = [
        ...(source.ports ?? []),
        {
          id: `port:${ownerPointer}`,
          nodeId: source.id,
          pointer: ownerPointer,
          filterPointer: gate.pointer,
          label: ownerPointer.slice(source.pointer.length + 1),
          direction: 'output',
          kind: 'event-response',
          connectionType: 'event-trigger',
          multiplicity: 'one'
        }
      ]
    }
  }

  const outputsByPointer = new Map<string, Set<FlowNode>>()
  for (const node of nodes)
    for (const port of node.ports ?? []) {
      if (port.direction === 'input') continue
      const owners = outputsByPointer.get(port.pointer)
      if (owners) owners.add(node)
      else outputsByPointer.set(port.pointer, new Set([node]))
    }
  for (const source of nodes.filter(
    node => node.kind !== 'filter' && node.ports?.some(port => port.direction === 'output')
  )) {
    for (const port of [...(source.ports ?? [])].filter(
      port => port.direction === 'output' && port.connectionType === 'event-trigger'
    )) {
      const event = eventNodes.get(eventNameFromResponse(valueAtPointer(value, port.pointer)) ?? '')
      const target = event ? entries.get(event.id) : undefined
      const ownerPointer = port.pointer.endsWith('/event')
        ? port.pointer.slice(0, port.pointer.lastIndexOf('/'))
        : port.pointer
      const conditionPointer = port.filterPointer ?? `${ownerPointer}/filters`
      const candidate = filtersByPointer.get(conditionPointer)
      const gate = candidate && !candidate.flowScopePointer ? candidate : undefined
      if (gate) {
        gate.flowEventPointer = port.pointer
        gate.flowTargetId = target?.id
        // Sequence step conditions keep their exact source pointer while the
        // visual hierarchy places them on the trigger's path.
        gate.parentId = source.id
        const input = gate.ports?.find(port => port.direction === 'input')
        const output = gate.ports?.find(port => port.id === `port:${gate.pointer}:event-output`)
        if (output) output.pointer = port.pointer
        const branch = responseInto(gate)
        if (branch) replaced.add(branch)
        for (const node of outputsByPointer.get(gate.pointer) ?? [])
          node.ports = node.ports?.filter(
            candidate => candidate.pointer !== gate.pointer || candidate.direction === 'input'
          )
        addEdge(source, gate, 'reference', 'filters', {
          fromPort: port.id,
          toPort: input?.id,
          sourcePointer: gate.pointer,
          filterPointer: gate.pointer,
          connectionType: 'filter-flow',
          data: branch?.data,
          dataPointer: branch?.dataPointer
        })
        if (target && output)
          addEdge(gate, target, 'event', port.label, {
            fromPort: output.id,
            toPort: target.ports?.find(port => port.direction === 'input')?.id,
            connectionType: 'event-trigger'
          })
      } else if (target) {
        addEdge(source, target, 'event', port.label, {
          fromPort: port.id,
          toPort: target.ports?.find(port => port.direction === 'input')?.id,
          connectionType: 'event-trigger'
        })
      }
    }
  }

  for (const [index, draft] of (options.draftNodes ?? []).entries()) {
    const draftPointer = `draft:${draft.id}`
    const draftNode = addNode({
      ...flowNodeFor(
        draft.name === 'filters' ? 'filter' : 'response',
        draft.label,
        draftPointer,
        draft.value,
        {
          summary: draft.name,
          x: 0,
          y: index * 90,
          ports: [
            {
              id: `port:${draftPointer}:response-input`,
              nodeId: nodeId('response', draftPointer),
              pointer: draftPointer,
              label: 'Response',
              direction: 'input',
              kind: 'response',
              connectionType: 'response',
              multiplicity: 'one'
            }
          ]
        }
      ),
      id: nodeId('response', draftPointer)
    })
    if (draft.name === 'filters') {
      draftNode.ports = draftNode.ports?.map(port => ({ ...port, nodeId: draftNode.id }))
      addFilterChildren(draftNode)
    }
  }

  const permutations = Array.isArray(root.permutations) ? root.permutations : []
  permutations.forEach((permutation, index) => {
    const permutationPath = pointer(pointer(rootPointer, 'permutations'), index)
    const node = addNode(
      flowNodeFor('permutation', `Permutation ${index + 1}`, permutationPath, permutation, {
        x: 80 + (index % 2) * 440,
        y: 760 + Math.floor(index / 2) * 260
      })
    )
    if (isRecord(permutation)) {
      if ('condition' in permutation) {
        const filterPath = pointer(permutationPath, 'condition')
        const filter = addNode(
          flowNodeFor('filter', 'Condition', filterPath, permutation.condition, {
            parentId: node.id,
            x: node.x + 220,
            y: node.y
          })
        )
        addEdge(node, filter, 'control')
      }
      if ('components' in permutation) {
        const group: FlowGroup = {
          id: `${node.id}:components`,
          label: `Permutation ${index + 1} components`,
          pointer: pointer(permutationPath, 'components'),
          nodeIds: [],
          x: node.x + 20,
          y: node.y + 70
        }
        groups.push(group)
        addComponents(permutation.components, group.pointer, group, group.x, group.y)
      }
    }
    addEdge(rootGroup, node, 'control', 'permutation')
  })

  return {
    nodes,
    edges: edges.filter(edge => !replaced.has(edge)),
    groups,
    rootPointer,
    errors: []
  }
}

export function flowNodeAt(graph: FlowGraph, id: string): FlowNode | undefined {
  return flowGraphIndex(graph).nodes.get(id)
}
