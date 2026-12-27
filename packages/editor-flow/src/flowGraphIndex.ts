import type { FlowEdge, FlowGraph, FlowGroup, FlowNode, FlowPort } from './flowModel'
import { pushTo } from './pushTo'

/**
 * Constant-time lookups over an immutable Flow graph.
 *
 * Graphs are rebuilt from source on every edit and never mutated afterwards,
 * so one index per graph object is cached and shared by every caller. Use it
 * instead of `graph.nodes.find(...)` in render paths: a canvas frame queries
 * nodes and ports once per edge and port.
 *
 * Building it hashes each node id once. Everything structural (parent links,
 * child lists, per-node edges, node kind) lives in typed arrays addressed by
 * the node's position in `graph.nodes`; the string-keyed Maps that app code
 * queries are derived from those arrays on first access.
 */
export type FlowGraphIndex = {
  /** Dense index of every node id, equal to its position in `graph.nodes`. */
  nodeIndex: ReadonlyMap<string, number>
  /** Dense parent index per node, or -1 for roots and unknown parents. */
  parent: Int32Array
  /** CSR child lists: children of node `i` are `childList[childStart[i]..childStart[i + 1])`. */
  childStart: Int32Array
  childList: Int32Array
  /** CSR edge lists holding indices into `graph.edges`, each edge once per endpoint node. */
  edgeStart: Int32Array
  edgeList: Int32Array
  /** Node kind in the upper byte, `FLOW_NODE_FREE` and `FLOW_NODE_EVENT_NAMED` flags below it. */
  descriptor: Uint32Array
  nodes: ReadonlyMap<string, FlowNode>
  groups: ReadonlyMap<string, FlowGroup>
  ports: ReadonlyMap<string, { node: FlowNode; port: FlowPort }>
  children: ReadonlyMap<string, readonly FlowNode[]>
  edgesByPort: ReadonlyMap<string, readonly FlowEdge[]>
  edgesByNode: ReadonlyMap<string, readonly FlowEdge[]>
  eventsByName: ReadonlyMap<string, FlowNode>
  nodesByPointer: ReadonlyMap<string, readonly FlowNode[]>
  /** A group card's visual categories. */
  visualGroupsByParent: ReadonlyMap<string, readonly FlowGroup[]>
}

/** Shift that moves a node kind code into the descriptor's upper byte. */
export const FLOW_NODE_KIND_SHIFT = 24
/** Not a group card or component row: a card drawn freely on the canvas. */
export const FLOW_NODE_FREE = 1
/** An event with a summary, so it is reachable through `eventsByName`. */
const FLOW_NODE_EVENT_NAMED = 2

const KIND_CODES = new Map<string, number>()
function kindCode(kind: string): number {
  let code = KIND_CODES.get(kind)
  if (code === undefined) {
    code = (KIND_CODES.size + 1) & 0xff
    KIND_CODES.set(kind, code)
  }
  return code
}

/** Descriptor kind code for a node kind, for comparing against `descriptor[i] >>> FLOW_NODE_KIND_SHIFT`. */
export function flowNodeKindCode(kind: FlowNode['kind']): number {
  return kindCode(kind)
}

const cache = new WeakMap<FlowGraph, FlowGraphIndex>()

function lazy<T>(compute: () => T): () => T {
  let value: T | undefined
  let ready = false
  return () => {
    if (!ready) {
      value = compute()
      ready = true
    }
    return value as T
  }
}

export function flowGraphIndex(graph: FlowGraph): FlowGraphIndex {
  const cached = cache.get(graph)
  if (cached) return cached
  const graphNodes = graph.nodes
  const graphEdges = graph.edges
  const count = graphNodes.length
  const nodeIndex = new Map<string, number>()
  for (let i = 0; i < count; i++) nodeIndex.set(graphNodes[i]!.id, i)

  const parent = new Int32Array(count)
  const descriptor = new Uint32Array(count)
  const childStart = new Int32Array(count + 1)
  for (let i = 0; i < count; i++) {
    const node = graphNodes[i]!
    const parentId = node.parentId
    const parentIdx = parentId ? nodeIndex.get(parentId) : undefined
    parent[i] = parentIdx ?? -1
    if (parentIdx !== undefined) childStart[parentIdx + 1]!++
    const kind = node.kind
    descriptor[i] =
      ((kindCode(kind) << FLOW_NODE_KIND_SHIFT) |
        (kind !== 'group' && kind !== 'component' ? FLOW_NODE_FREE : 0) |
        (kind === 'event' && node.summary ? FLOW_NODE_EVENT_NAMED : 0)) >>>
      0
  }
  for (let i = 0; i < count; i++) childStart[i + 1]! += childStart[i]!
  const childList = new Int32Array(childStart[count]!)
  const childFill = childStart.slice(0, count)
  for (let i = 0; i < count; i++) {
    const p = parent[i]!
    if (p >= 0) childList[childFill[p]!++] = i
  }

  const edgeCount = graphEdges.length
  const edgeFrom = new Int32Array(edgeCount)
  const edgeTo = new Int32Array(edgeCount)
  const edgeStart = new Int32Array(count + 1)
  for (let e = 0; e < edgeCount; e++) {
    const edge = graphEdges[e]!
    const from = nodeIndex.get(edge.from) ?? -1
    const to = nodeIndex.get(edge.to) ?? -1
    edgeFrom[e] = from
    edgeTo[e] = to
    if (from >= 0) edgeStart[from + 1]!++
    if (to >= 0 && to !== from) edgeStart[to + 1]!++
  }
  for (let i = 0; i < count; i++) edgeStart[i + 1]! += edgeStart[i]!
  const edgeList = new Int32Array(edgeStart[count]!)
  const edgeFill = edgeStart.slice(0, count)
  for (let e = 0; e < edgeCount; e++) {
    const from = edgeFrom[e]!
    const to = edgeTo[e]!
    if (from >= 0) edgeList[edgeFill[from]!++] = e
    if (to >= 0 && to !== from) edgeList[edgeFill[to]!++] = e
  }

  const getNodes = lazy(() => {
    const map = new Map<string, FlowNode>()
    for (let i = 0; i < count; i++) map.set(graphNodes[i]!.id, graphNodes[i]!)
    return map
  })
  const getChildren = lazy(() => {
    const map = new Map<string, FlowNode[]>()
    for (let i = 0; i < count; i++) {
      const from = childStart[i]!
      const to = childStart[i + 1]!
      if (from === to) continue
      const list: FlowNode[] = []
      for (let c = from; c < to; c++) list.push(graphNodes[childList[c]!]!)
      map.set(graphNodes[i]!.id, list)
    }
    // Children of ids that are not nodes keep their parent key, as before.
    for (let i = 0; i < count; i++) {
      if (parent[i]! < 0 && graphNodes[i]!.parentId)
        pushTo(map, graphNodes[i]!.parentId!, graphNodes[i]!)
    }
    return map
  })
  const getEdgesByNode = lazy(() => {
    const map = new Map<string, FlowEdge[]>()
    for (let i = 0; i < count; i++) {
      const from = edgeStart[i]!
      const to = edgeStart[i + 1]!
      if (from === to) continue
      const list: FlowEdge[] = []
      for (let c = from; c < to; c++) list.push(graphEdges[edgeList[c]!]!)
      map.set(graphNodes[i]!.id, list)
    }
    for (let e = 0; e < edgeCount; e++) {
      const edge = graphEdges[e]!
      if (edgeFrom[e]! < 0) pushTo(map, edge.from, edge)
      if (edgeTo[e]! < 0 && edge.to !== edge.from) pushTo(map, edge.to, edge)
    }
    return map
  })
  const getPorts = lazy(() => {
    const map = new Map<string, { node: FlowNode; port: FlowPort }>()
    for (let i = 0; i < count; i++) {
      const node = graphNodes[i]!
      const ports = node.ports
      if (ports)
        for (let p = 0; p < ports.length; p++) map.set(ports[p]!.id, { node, port: ports[p]! })
    }
    return map
  })
  const getEdgesByPort = lazy(() => {
    const map = new Map<string, FlowEdge[]>()
    for (let e = 0; e < edgeCount; e++) {
      const edge = graphEdges[e]!
      if (edge.fromPort) pushTo(map, edge.fromPort, edge)
      if (edge.toPort && edge.toPort !== edge.fromPort) pushTo(map, edge.toPort, edge)
    }
    return map
  })
  const getEventsByName = lazy(() => {
    const map = new Map<string, FlowNode>()
    for (let i = 0; i < count; i++) {
      if (!(descriptor[i]! & FLOW_NODE_EVENT_NAMED)) continue
      const node = graphNodes[i]!
      if (!map.has(node.summary!)) map.set(node.summary!, node)
    }
    return map
  })
  const getNodesByPointer = lazy(() => {
    const map = new Map<string, FlowNode[]>()
    for (let i = 0; i < count; i++) pushTo(map, graphNodes[i]!.pointer, graphNodes[i]!)
    return map
  })
  const getGroups = lazy(() => new Map(graph.groups.map(group => [group.id, group])))
  const getVisualGroupsByParent = lazy(() => {
    const map = new Map<string, FlowGroup[]>()
    for (const group of graph.groups)
      if (group.visualOnly && group.parentGroupId) pushTo(map, group.parentGroupId, group)
    return map
  })

  const index: FlowGraphIndex = {
    nodeIndex,
    parent,
    childStart,
    childList,
    edgeStart,
    edgeList,
    descriptor,
    get nodes() {
      return getNodes()
    },
    get groups() {
      return getGroups()
    },
    get ports() {
      return getPorts()
    },
    get children() {
      return getChildren()
    },
    get edgesByPort() {
      return getEdgesByPort()
    },
    get edgesByNode() {
      return getEdgesByNode()
    },
    get eventsByName() {
      return getEventsByName()
    },
    get nodesByPointer() {
      return getNodesByPointer()
    },
    get visualGroupsByParent() {
      return getVisualGroupsByParent()
    }
  }
  cache.set(graph, index)
  return index
}

/** Find the first node of a kind at a JSON pointer. */
export function flowNodeAtPointer(
  graph: FlowGraph,
  pointer: string,
  kind?: FlowNode['kind']
): FlowNode | undefined {
  const candidates = flowGraphIndex(graph).nodesByPointer.get(pointer)
  return kind ? candidates?.find(node => node.kind === kind) : candidates?.[0]
}

/** Walk from a node to the graph root through visual parents, nearest first. */
export function flowAncestors(graph: FlowGraph, nodeId: string): FlowNode[] {
  const index = flowGraphIndex(graph)
  const ancestors: FlowNode[] = []
  const start = index.nodeIndex.get(nodeId)
  if (start === undefined) return ancestors
  const seen = new Set<number>([start])
  let current = index.parent[start]!
  while (current >= 0 && !seen.has(current)) {
    seen.add(current)
    ancestors.push(graph.nodes[current]!)
    current = index.parent[current]!
  }
  return ancestors
}

/**
 * Append every visual descendant of node `rootIdx` to `out`, breadth-first,
 * as dense node indices. Returns `out` for chaining.
 */
export function flowDescendantIndices(
  index: FlowGraphIndex,
  rootIdx: number,
  out: number[] = []
): number[] {
  const { childStart, childList } = index
  const seen = new Set<number>([rootIdx])
  const first = out.length
  let head = first
  let tail = first
  out.push(rootIdx)
  tail++
  while (head < tail) {
    const node = out[head++]!
    for (let c = childStart[node]!, end = childStart[node + 1]!; c < end; c++) {
      const child = childList[c]!
      if (seen.has(child)) continue
      seen.add(child)
      out.push(child)
      tail++
    }
  }
  // Drop the root that seeded the queue.
  out.splice(first, 1)
  return out
}

/** Every visual descendant of a node, in breadth-first order. */
export function flowDescendants(graph: FlowGraph, nodeId: string): FlowNode[] {
  const index = flowGraphIndex(graph)
  const rootIdx = index.nodeIndex.get(nodeId)
  if (rootIdx === undefined) {
    // Dangling parent ids still own children in the string-keyed view.
    const result: FlowNode[] = []
    const seen = new Set<string>([nodeId])
    const queue = [nodeId]
    while (queue.length) {
      for (const child of index.children.get(queue.shift()!) ?? []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        result.push(child)
        queue.push(child.id)
      }
    }
    return result
  }
  const indices = flowDescendantIndices(index, rootIdx)
  const result = new Array<FlowNode>(indices.length)
  for (let i = 0; i < indices.length; i++) result[i] = graph.nodes[indices[i]!]!
  return result
}

/** The event whose response tree holds `nodeId` (itself, when it is an event). */
export function flowOwningEvent(graph: FlowGraph, nodeId: string): FlowNode | undefined {
  const { nodes } = flowGraphIndex(graph)
  const seen = new Set<string>()
  let node = nodes.get(nodeId)
  while (node && node.kind !== 'event' && node.parentId && !seen.has(node.id)) {
    seen.add(node.id)
    node = nodes.get(node.parentId)
  }
  return node?.kind === 'event' ? node : undefined
}
