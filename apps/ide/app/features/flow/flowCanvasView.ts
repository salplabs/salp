import {
  flowCanvasMoves,
  flowComponentFields,
  flowConnectorPath,
  flowConnectorPoint,
  flowEdgeEndpoints,
  flowGraphIndex,
  flowNodeRows,
  flowPortLabel,
  type FlowCanvasGeometry,
  type FlowConnectorSide,
  type FlowEdge,
  type FlowField,
  type FlowGraph,
  type FlowNode,
  type FlowNodeRow,
  type FlowPoint,
  type FlowPort,
  type FlowRect
} from '@salpland/editor-flow'

/** Canvas presentation of one node. Built once per relevant change and reused by identity. */
export type FlowNodeView = {
  id: string
  node: FlowNode
  x: number
  y: number
  width: number
  height: number
  kindLabel: string
  title: string
  subtitle?: string
  icon: string
  /** Kind color for the card header, ring and pins. */
  accent: string
  /** Namespace shown muted before `name`, such as `minecraft:`. */
  prefix?: string
  name: string
  /** Card rows in display order; pins sit at the center of their row. */
  rows: readonly FlowNodeRow[]
  /** Inline properties beside a component's name. */
  fields: readonly FlowField[]
  tooltip: string
  ariaLabel: string
  selected: boolean
  primary: boolean
  related: boolean
  draft: boolean
  collapsed: boolean
  hiddenChildren: number
  ports: FlowPortView[]
}

type FlowPortState = 'connecting' | 'compatible' | 'incompatible' | null

type FlowPinShape = 'circle' | 'diamond' | 'arrow'

export type FlowPortView = {
  id: string
  port: FlowPort
  /** Readable label shown beside the pin. */
  label: string
  color: string
  shape: FlowPinShape
  side: FlowConnectorSide
  x: number
  y: number
  action: '+' | '−'
  connected: boolean
  state: FlowPortState
  title: string
  ariaLabel: string
}

type FlowEdgeEmphasis = 'normal' | 'related' | 'muted'

export type FlowEdgeView = {
  id: string
  edge: FlowEdge
  path: string
  color: string
  dashed: boolean
  className: string
  label?: string
  labelX: number
  labelY: number
  selectable: boolean
  selected: boolean
  emphasis: FlowEdgeEmphasis
  /** World bounds of the connector, used for viewport culling. */
  bounds: FlowRect
}

const RESPONSE_ICONS: Record<string, string> = {
  trigger: 'i-lucide-zap',
  queue_command: 'i-lucide-terminal',
  run_command: 'i-lucide-terminal',
  set_property: 'i-lucide-sliders-horizontal',
  emit_vibration: 'i-lucide-audio-waveform',
  emit_particle: 'i-lucide-sparkles',
  play_sound: 'i-lucide-volume-2',
  play_effect: 'i-lucide-sparkles',
  die: 'i-lucide-skull',
  damage: 'i-lucide-swords',
  transformation: 'i-lucide-repeat',
  'minecraft:transformation': 'i-lucide-repeat'
}

const KIND_ICONS: Record<FlowNode['kind'], string> = {
  group: 'i-lucide-folder',
  component: 'i-lucide-box',
  permutation: 'i-lucide-git-fork',
  event: 'i-lucide-zap',
  filter: 'i-lucide-filter',
  sequence: 'i-lucide-list-ordered',
  randomize: 'i-lucide-shuffle',
  response: 'i-lucide-corner-down-right',
  raw: 'i-lucide-file-warning'
}

/** Pin and wire colors follow what flows through them, as in established node editors. */
const FLOW_COLORS: Record<string, string> = {
  'event-trigger': '#f59e0b',
  response: '#a78bfa',
  'filter-flow': '#14b8a6',
  filter: '#14b8a6',
  'group-add': '#22c55e',
  'group-remove': '#ef4444',
  'group-target': '#8b5cf6'
}

export function flowPinColor(port: Pick<FlowPort, 'kind' | 'connectionType'>): string {
  return port.kind === 'filter'
    ? FLOW_COLORS.filter!
    : (FLOW_COLORS[port.connectionType] ?? FLOW_COLORS.response!)
}

function flowPinShape(port: Pick<FlowPort, 'kind' | 'connectionType'>): FlowPinShape {
  return port.kind === 'filter' || port.connectionType === 'filter-flow' ? 'diamond' : 'arrow'
}

/** Model port names phrased for the canvas. */
const PORT_LABELS: Record<string, string> = {
  'Event entry': 'Trigger',
  'Trigger event': 'Event',
  Response: 'In',
  'Component group': 'Group'
}

/** `minecraft:entity_spawned` becomes a muted `minecraft:` and the readable `entity_spawned`. */
export function flowSplitIdentifier(value: string): { prefix?: string; name: string } {
  const index = value.lastIndexOf(':')
  return index > 0 && index < value.length - 1
    ? { prefix: value.slice(0, index + 1), name: value.slice(index + 1) }
    : { name: value }
}

function triggerTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>).event === 'string'
  ) {
    return (value as Record<string, string>).event || undefined
  }
  return undefined
}

/** Human-facing text for a node card; the source identity stays in `node`. */
export function flowNodeDisplay(
  node: FlowNode
): Pick<FlowNodeView, 'kindLabel' | 'title' | 'subtitle' | 'icon'> {
  const icon =
    node.kind === 'response'
      ? (RESPONSE_ICONS[node.summary ?? ''] ?? KIND_ICONS.response)
      : KIND_ICONS[node.kind]
  switch (node.kind) {
    case 'event':
      return { kindLabel: 'Event', title: node.summary ?? node.label, icon }
    case 'component':
      return { kindLabel: 'Component', title: node.label, subtitle: node.summary, icon }
    case 'filter':
      return { kindLabel: 'Filter', title: node.label, icon }
    case 'sequence':
    case 'randomize': {
      const steps = Array.isArray(node.value) ? node.value.length : 0
      return {
        kindLabel: node.kind === 'sequence' ? 'Sequence' : 'Randomize',
        title: node.label,
        subtitle: `${steps} step${steps === 1 ? '' : 's'}`,
        icon
      }
    }
    case 'response': {
      const target = node.summary === 'trigger' ? triggerTarget(node.value) : undefined
      return {
        kindLabel: 'Response',
        title: node.label,
        subtitle: target ? `→ ${target}` : node.summary !== node.label ? node.summary : undefined,
        icon
      }
    }
    case 'raw':
      return { kindLabel: 'Source only', title: node.label, icon }
    default:
      return {
        kindLabel: node.kind,
        title: node.label,
        subtitle: node.summary !== node.label ? node.summary : undefined,
        icon
      }
  }
}

function flowNodeTooltip(node: FlowNode): string {
  if (node.kind === 'filter')
    return `${node.label}: ${node.details?.map(field => `${field.label}: ${field.value}`).join('; ')}`
  if (node.kind === 'event') return `Event: ${node.summary ?? node.label}`
  if (node.kind === 'component') return `${node.label} (${node.summary ?? node.pointer})`
  if (node.summary && node.summary !== node.label) return `${node.label} (${node.summary})`
  return node.label
}

function flowNodeAriaLabel(node: FlowNode): string {
  const details = node.kind === 'event' && node.summary ? ` ${node.summary}` : ''
  const kind = node.kind === 'raw' ? 'source-only node' : node.kind
  return `${kind}${details}: ${node.kind === 'filter' ? flowNodeTooltip(node) : node.label}`
}

export function isFlowEditableEdge(edge: FlowEdge): boolean {
  return Boolean(
    edge.fromPort &&
    (edge.kind === 'event' ||
      edge.connectionType === 'response' ||
      edge.connectionType === 'filter-flow' ||
      (edge.kind === 'reference' && (edge.label === 'add' || edge.label === 'remove')))
  )
}

function flowPortHasConnection(graph: FlowGraph, portId: string): boolean {
  return Boolean(flowGraphIndex(graph).edgesByPort.get(portId)?.length)
}

export function flowPortAction(graph: FlowGraph, port: FlowPort): '+' | '−' {
  return flowPortHasConnection(graph, port.id) &&
    (port.direction === 'input' || port.multiplicity === 'one')
    ? '−'
    : '+'
}

type FlowPortFace = Omit<FlowPortView, 'side' | 'x' | 'y' | 'state'>

/** The part of a card that only depends on the graph: text, icons, rows and pins. */
type FlowNodeFace = {
  view: Omit<
    FlowNodeView,
    keyof FlowRect | 'selected' | 'primary' | 'related' | 'collapsed' | 'hiddenChildren' | 'ports'
  >
  ports: readonly FlowPortFace[]
  children: number
}

export type FlowNodeViewInput = {
  faces: readonly FlowNodeFace[]
  geometry: FlowCanvasGeometry
  hidden: ReadonlySet<string>
  selected: ReadonlySet<string>
  primaryId: string | null
  related: ReadonlySet<string>
  collapsedNodes: Readonly<Record<string, boolean>>
  connectingPortId: string | null
  isCompatible: (node: FlowNode, port: FlowPort) => boolean
}

/** Views together with the input they were built from, so the next build can start from them. */
type FlowViewLayer<Input, View> = { input: Input; views: View[] }
export type FlowNodeLayer = FlowViewLayer<FlowNodeViewInput, FlowNodeView>
export type FlowEdgeLayer = FlowViewLayer<FlowEdgeViewInput, FlowEdgeView>

const NO_FIELDS: readonly FlowField[] = []
const NO_ROWS: readonly FlowNodeRow[] = []

function portFace(graph: FlowGraph, node: FlowNode, port: FlowPort): FlowPortFace {
  const action = flowPortAction(graph, port)
  const target = port.kind === 'trigger' ? triggerTarget(node.value) : undefined
  return {
    id: port.id,
    port,
    label: target ? `→ ${target}` : (PORT_LABELS[port.label] ?? flowPortLabel(port)),
    color: flowPinColor(port),
    shape: flowPinShape(port),
    action,
    connected: flowPortHasConnection(graph, port.id),
    title: `${action === '−' ? 'Remove connection' : 'Add connection'}: ${port.label}`,
    ariaLabel:
      action === '−'
        ? `Remove ${node.label} ${port.label} connection`
        : port.direction === 'output'
          ? `Connect ${node.label} ${port.label}`
          : `Connect to ${node.label} ${port.label}`
  }
}

export function compileFlowNodeFaces(graph: FlowGraph): FlowNodeFace[] {
  const { children } = flowGraphIndex(graph)
  return graph.nodes.map(node => {
    const display =
      node.kind === 'group'
        ? { kindLabel: 'Group', title: node.label.replace(/^Group · /, ''), icon: KIND_ICONS.group }
        : flowNodeDisplay(node)
    return {
      view: {
        id: node.id,
        node,
        ...display,
        accent: node.color,
        ...(node.kind === 'event' || node.kind === 'group'
          ? flowSplitIdentifier(display.title)
          : { name: display.title }),
        rows:
          node.kind === 'component' || node.kind === 'group' ? NO_ROWS : flowNodeRows(graph, node),
        fields: node.kind === 'component' ? flowComponentFields(node) : NO_FIELDS,
        tooltip: flowNodeTooltip(node),
        ariaLabel: flowNodeAriaLabel(node),
        draft: node.pointer.startsWith('draft:')
      },
      ports: (node.ports ?? []).map(port => portFace(graph, node, port)),
      children: children.get(node.id)?.length ?? 0
    }
  })
}

function portState(input: FlowNodeViewInput, node: FlowNode, port: FlowPort): FlowPortState {
  if (!input.connectingPortId) return null
  if (input.connectingPortId === port.id) return 'connecting'
  return input.isCompatible(node, port) ? 'compatible' : 'incompatible'
}

/** What moved, when the geometry's positions are the only difference between two inputs. */
function movesOnly<Input extends { geometry: FlowCanvasGeometry }>(previous: Input, next: Input) {
  return shallowEqual(previous, next, 'geometry')
    ? flowCanvasMoves(previous.geometry, next.geometry)
    : null
}

/** Card views for every rendered (non-hidden) node, starting from the previous frame's. */
export function buildFlowNodeViews(
  input: FlowNodeViewInput,
  previous?: FlowNodeLayer
): FlowNodeLayer {
  const { geometry } = input
  const moves = previous && movesOnly(previous.input, input)
  if (moves)
    return {
      input,
      views: stableFlowList(
        previous.views,
        previous.views.map(view =>
          moves.node(view.id)
            ? {
                ...view,
                ...geometry.nodes.get(view.id)!,
                ports: view.ports.map(port => {
                  const { x, y } = geometry.ports.get(port.id)!.lane
                  return { ...port, x, y }
                })
              }
            : view
        )
      )
    }
  const views: FlowNodeView[] = []
  for (const { view, ports, children } of input.faces) {
    if (input.hidden.has(view.id)) continue
    const rect = geometry.nodes.get(view.id)
    if (!rect) continue
    const collapsed = Boolean(input.collapsedNodes[view.id])
    views.push({
      ...view,
      ...rect,
      selected: input.selected.has(view.id),
      primary: input.primaryId === view.id,
      related: input.related.has(view.id),
      collapsed,
      hiddenChildren: collapsed ? children : 0,
      ports: ports.flatMap(face => {
        const placement = geometry.ports.get(face.id)
        return placement
          ? {
              ...face,
              side: placement.side,
              x: placement.lane.x,
              y: placement.lane.y,
              state: portState(input, view.node, face.port)
            }
          : []
      })
    })
  }
  return { input, views: reuseFlowViews(previous?.views, views, sameNodeView) }
}

/** Equal own values, except those of `skip`, which the caller compares. */
export function shallowEqual<View extends object>(
  left: View,
  right: View,
  skip?: keyof View
): boolean {
  let keys = 0
  for (const key in left) {
    if (key !== skip && left[key] !== right[key]) return false
    keys++
  }
  for (const _ in right) keys--
  return keys === 0
}

function sameNodeView(left: FlowNodeView, right: FlowNodeView): boolean {
  return (
    left.ports.length === right.ports.length &&
    shallowEqual(left, right, 'ports') &&
    left.ports.every((port, index) => shallowEqual(port, right.ports[index]!))
  )
}

function sameEdgeView(left: FlowEdgeView, right: FlowEdgeView): boolean {
  return shallowEqual(left, right, 'bounds') && shallowEqual(left.bounds, right.bounds)
}

/**
 * Reuse the previous view object whenever its content is unchanged so child
 * components receive identical props and keyed native rows retain their inputs.
 */
export function reuseFlowViews<T extends { id: string }>(
  previous: readonly T[] | undefined,
  next: T[],
  same: (left: T, right: T) => boolean
): T[] {
  if (!previous?.length) return next
  const byId = new Map(previous.map(view => [view.id, view]))
  return stableFlowList(
    previous,
    next.map(view => {
      const before = byId.get(view.id)
      return before && same(before, view) ? before : view
    })
  )
}

/** Return `previous` when both lists hold the same items, keeping array identity stable. */
export function stableFlowList<T>(previous: readonly T[] | undefined, next: T[]): T[] {
  if (
    previous &&
    previous.length === next.length &&
    previous.every((item, index) => item === next[index])
  )
    return previous as T[]
  return next
}

/** The part of a wire that only depends on the graph. */
type FlowEdgeFace = Pick<
  FlowEdgeView,
  'id' | 'edge' | 'color' | 'dashed' | 'className' | 'selectable'
>

export type FlowEdgeViewInput = {
  graph: FlowGraph
  faces: readonly FlowEdgeFace[]
  geometry: FlowCanvasGeometry
  hidden: ReadonlySet<string>
  selectedEdgeId: string | null
  /** Nodes whose connections are emphasized (selection or hover). */
  focus: ReadonlySet<string>
}

export function compileFlowEdgeFaces(graph: FlowGraph): FlowEdgeFace[] {
  const { ports } = flowGraphIndex(graph)
  const faces: FlowEdgeFace[] = []
  for (const edge of graph.edges) {
    // Membership is shown by the card and group changes by chips, not wires.
    if (
      edge.kind === 'contains' ||
      edge.connectionType === 'group-add' ||
      edge.connectionType === 'group-remove' ||
      edge.connectionType === 'group-target'
    )
      continue
    const port = edge.fromPort ? ports.get(edge.fromPort)?.port : undefined
    faces.push({
      id: edge.id,
      edge,
      color: port
        ? flowPinColor(port)
        : edge.kind === 'event'
          ? FLOW_COLORS['event-trigger']!
          : FLOW_COLORS.response!,
      dashed: edge.connectionType === 'filter-flow' && !port,
      className: [`connection-${edge.connectionType ?? edge.kind}`, edge.kind, edge.label ?? '']
        .join(' ')
        .trim(),
      selectable: isFlowEditableEdge(edge)
    })
  }
  return faces
}

const EDGE_BOUNDS_PADDING = 80

function wireRoute(
  start: FlowPoint,
  end: FlowPoint
): Pick<FlowEdgeView, 'path' | 'labelX' | 'labelY' | 'bounds'> {
  const middle = flowConnectorPoint(start, end, 0.5)
  return {
    path: flowConnectorPath(start, end),
    labelX: middle.x,
    labelY: middle.y - 6,
    bounds: {
      x: Math.min(start.x, end.x) - EDGE_BOUNDS_PADDING,
      y: Math.min(start.y, end.y) - EDGE_BOUNDS_PADDING,
      width: Math.abs(end.x - start.x) + EDGE_BOUNDS_PADDING * 2,
      height: Math.abs(end.y - start.y) + EDGE_BOUNDS_PADDING * 2
    }
  }
}

/** Wire views for every drawn edge, starting from the previous frame's. */
export function buildFlowEdgeViews(
  input: FlowEdgeViewInput,
  previous?: FlowEdgeLayer
): FlowEdgeLayer {
  const { geometry } = input
  const moves = previous && movesOnly(previous.input, input)
  if (moves)
    return {
      input,
      views: stableFlowList(
        previous.views,
        previous.views.map(view =>
          moves.edge(view.edge)
            ? { ...view, ...wireRoute(...flowEdgeEndpoints(geometry, view.edge)!) }
            : view
        )
      )
    }
  // Only recede the rest of the graph when the focus actually has wires;
  // focusing an unconnected node must not make every connection disappear.
  const index = flowGraphIndex(input.graph)
  const focusConnected = [...input.focus].some(id =>
    index.edgesByNode.get(id)?.some(edge => edge.kind !== 'contains')
  )
  const views: FlowEdgeView[] = []
  for (const face of input.faces) {
    const { edge } = face
    if (input.hidden.has(edge.from) || input.hidden.has(edge.to)) continue
    const endpoints = flowEdgeEndpoints(geometry, edge)
    if (!endpoints) continue
    const related = input.focus.has(edge.from) || input.focus.has(edge.to)
    const selected = input.selectedEdgeId === edge.id
    views.push({
      ...face,
      ...wireRoute(...endpoints),
      selected,
      emphasis: selected || related ? 'related' : focusConnected ? 'muted' : 'normal'
    })
  }
  return { input, views: reuseFlowViews(previous?.views, views, sameEdgeView) }
}
