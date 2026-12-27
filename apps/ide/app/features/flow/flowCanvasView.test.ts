import { describe, expect, it } from 'vitest'
import {
  buildFlowGraph,
  computeFlowCanvasGeometry,
  translateFlowSelection,
  defaultFlowLayout,
  type FlowGraph
} from '@salpland/editor-flow'
import {
  buildFlowEdgeViews,
  buildFlowNodeViews,
  compileFlowEdgeFaces,
  compileFlowNodeFaces,
  flowNodeDisplay,
  stableFlowList,
  type FlowEdgeViewInput,
  type FlowNodeViewInput
} from './flowCanvasView'

const GRAPH = buildFlowGraph({
  'minecraft:entity': {
    components: { 'minecraft:health': { value: 20 } },
    events: {
      'minecraft:entity_spawned': { trigger: 'demo:ready', queue_command: { command: ['say hi'] } },
      'demo:ready': { sequence: [{ trigger: 'demo:ready' }] }
    }
  }
})

function input(graph: FlowGraph, overrides: Partial<FlowNodeViewInput> = {}): FlowNodeViewInput {
  return {
    faces: compileFlowNodeFaces(graph),
    geometry: computeFlowCanvasGeometry(graph, defaultFlowLayout(graph)),
    hidden: new Set(),
    selected: new Set(),
    primaryId: null,
    related: new Set(),
    collapsedNodes: {},
    connectingPortId: null,
    isCompatible: () => false,
    ...overrides
  }
}

function edgeInput(overrides: Partial<FlowEdgeViewInput> = {}): FlowEdgeViewInput {
  return {
    graph: GRAPH,
    faces: compileFlowEdgeFaces(GRAPH),
    geometry: computeFlowCanvasGeometry(GRAPH, defaultFlowLayout(GRAPH)),
    hidden: new Set(),
    selectedEdgeId: null,
    focus: new Set(),
    ...overrides
  }
}

describe('flowNodeDisplay', () => {
  it('leads event cards with the event name', () => {
    const event = GRAPH.nodes.find(node => node.summary === 'minecraft:entity_spawned')!
    expect(flowNodeDisplay(event)).toMatchObject({
      kindLabel: 'Event',
      title: 'minecraft:entity_spawned',
      icon: 'i-lucide-zap'
    })
  })

  it('shows trigger targets and container step counts', () => {
    const trigger = GRAPH.nodes.find(node => node.pointer.endsWith('entity_spawned/trigger'))!
    const sequence = GRAPH.nodes.find(node => node.kind === 'sequence')!
    expect(flowNodeDisplay(trigger).subtitle).toBe('→ demo:ready')
    expect(flowNodeDisplay(sequence).subtitle).toBe('1 step')
  })
})

describe('buildFlowNodeViews', () => {
  it('skips hidden nodes and marks selection state', () => {
    const event = GRAPH.nodes.find(node => node.kind === 'event')!
    const views = buildFlowNodeViews(
      input(GRAPH, {
        selected: new Set([event.id]),
        primaryId: event.id,
        hidden: new Set(['component:/minecraft:entity/components/minecraft:health'])
      })
    ).views
    expect(
      views.some(view => view.id === 'component:/minecraft:entity/components/minecraft:health')
    ).toBe(false)
    expect(views.find(view => view.id === event.id)).toMatchObject({
      selected: true,
      primary: true
    })
  })

  it('flags compatible and incompatible ports while connecting', () => {
    const responses = 'port:/minecraft:entity/events/demo:ready:responses'
    const views = buildFlowNodeViews(
      input(GRAPH, {
        connectingPortId: responses,
        isCompatible: (_node, port) => port.direction === 'input'
      })
    ).views
    const states = new Set(views.flatMap(view => view.ports.map(port => port.state)))
    expect(states).toEqual(new Set(['connecting', 'compatible', 'incompatible']))
  })

  it('counts children hidden by a collapsed branch', () => {
    const event = GRAPH.nodes.find(node => node.summary === 'minecraft:entity_spawned')!
    const view = buildFlowNodeViews(
      input(GRAPH, { collapsedNodes: { [event.id]: true } })
    ).views.find(candidate => candidate.id === event.id)!
    expect(view.collapsed).toBe(true)
    expect(view.hiddenChildren).toBe(2)
  })

  it('reuses unchanged view objects so child components skip rendering', () => {
    const first = buildFlowNodeViews(input(GRAPH))
    const base = first.input
    const selected = new Set([first.views[1]!.id])
    const next = buildFlowNodeViews({ ...base, selected }, first)
    expect(next.views[0]).toBe(first.views[0])
    expect(next.views[1]).not.toBe(first.views[1])
    expect(buildFlowNodeViews({ ...base, selected: new Set() }, first).views).toBe(first.views)
  })

  it('replaces only the moved cards and their wires during a drag', () => {
    const layout = defaultFlowLayout(GRAPH)
    const trigger = GRAPH.nodes.find(node => node.pointer.endsWith('entity_spawned/trigger'))!
    const nodes = buildFlowNodeViews(input(GRAPH))
    const edges = buildFlowEdgeViews(edgeInput({ geometry: nodes.input.geometry }))
    const geometry = computeFlowCanvasGeometry(
      GRAPH,
      translateFlowSelection(layout, GRAPH, new Set([trigger.id]), { x: 13, y: -7 }),
      { previous: nodes.input.geometry }
    )
    const movedNodes = buildFlowNodeViews({ ...nodes.input, geometry }, nodes).views
    const movedEdges = buildFlowEdgeViews({ ...edges.input, geometry }, edges).views

    expect(movedNodes).toEqual(buildFlowNodeViews({ ...nodes.input, geometry }).views)
    expect(movedEdges).toEqual(buildFlowEdgeViews({ ...edges.input, geometry }).views)
    expect(movedNodes.filter(view => !nodes.views.includes(view)).map(view => view.id)).toEqual([
      trigger.id
    ])
    const replaced = movedEdges.filter(view => !edges.views.includes(view))
    expect(replaced.length).toBeGreaterThan(0)
    expect(replaced.length).toBeLessThan(edges.views.length)
    expect(replaced.every(({ edge }) => edge.from === trigger.id || edge.to === trigger.id)).toBe(
      true
    )
  })
})

describe('buildFlowEdgeViews', () => {
  it('omits group membership edges and mutes unrelated connections when focused', () => {
    const event = GRAPH.nodes.find(node => node.summary === 'demo:ready')!
    const { views } = buildFlowEdgeViews(edgeInput({ focus: new Set([event.id]) }))
    expect(views.some(view => view.edge.kind === 'contains')).toBe(false)
    expect(
      views
        .filter(view => view.edge.from === event.id || view.edge.to === event.id)
        .every(view => view.emphasis === 'related')
    ).toBe(true)
    expect(views.some(view => view.emphasis === 'muted')).toBe(true)
    const unconnected = buildFlowEdgeViews(
      edgeInput({
        focus: new Set(['component:/minecraft:entity/components/minecraft:health'])
      })
    )
    expect(unconnected.views.every(view => view.emphasis === 'normal')).toBe(true)
  })
})

describe('stableFlowList', () => {
  it('keeps array identity when items are unchanged', () => {
    const items = [{ id: 'a' }, { id: 'b' }]
    expect(stableFlowList(items, [...items])).toBe(items)
    expect(stableFlowList(items, [items[0]!])).not.toBe(items)
  })
})
