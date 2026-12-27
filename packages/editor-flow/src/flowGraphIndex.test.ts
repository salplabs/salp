import { describe, expect, it } from 'vite-plus/test'
import { buildFlowGraph, flowNodeAt } from './flowModel'
import {
  FLOW_NODE_FREE,
  FLOW_NODE_KIND_SHIFT,
  flowNodeKindCode,
  flowAncestors,
  flowDescendants,
  flowOwningEvent,
  flowGraphIndex,
  flowNodeAtPointer
} from './flowGraphIndex'
import {
  computeFlowCanvasGeometry,
  flowBoundsOf,
  flowCanvasMoves,
  flowConnectorPath,
  flowConnectorPoint,
  flowEdgeEndpoints
} from './flowCanvasGeometry'
import { defaultFlowLayout } from './flowLayouts'
import { FLOW_METRICS } from './flowNodeAnatomy'
import { translateFlowSelection } from './flowSelection'

const ENTITY = {
  'minecraft:entity': {
    components: { 'minecraft:health': { value: 20 } },
    component_groups: { 'demo:adult': { 'minecraft:movement': { value: 0.2 } } },
    events: {
      'demo:grow': {
        sequence: [
          { filters: { test: 'is_baby', value: true }, add: { component_groups: ['demo:adult'] } },
          { trigger: 'demo:done' }
        ]
      },
      'demo:done': {}
    }
  }
}

describe('flowGraphIndex', () => {
  const graph = buildFlowGraph(ENTITY)
  const index = flowGraphIndex(graph)

  it('caches one index per immutable graph', () => {
    expect(flowGraphIndex(graph)).toBe(index)
    expect(flowGraphIndex(buildFlowGraph(ENTITY))).not.toBe(index)
  })

  it('looks up nodes, ports, events and pointers in constant time', () => {
    for (const node of graph.nodes) expect(index.nodes.get(node.id)).toBe(node)
    expect(flowNodeAt(graph, 'event:/minecraft:entity/events/demo:done')?.summary).toBe('demo:done')
    expect(index.eventsByName.get('demo:grow')?.kind).toBe('event')
    expect(index.ports.get('port:/minecraft:entity/events/demo:grow:input')?.node.summary).toBe(
      'demo:grow'
    )
    expect(
      flowNodeAtPointer(graph, '/minecraft:entity/events/demo:grow/sequence', 'sequence')?.kind
    ).toBe('sequence')
    expect(
      flowNodeAtPointer(graph, '/minecraft:entity/events/demo:grow/sequence', 'event')
    ).toBeUndefined()
  })

  it('lists edges on both endpoints and ports', () => {
    for (const edge of graph.edges) {
      expect(index.edgesByNode.get(edge.from)).toContain(edge)
      expect(index.edgesByNode.get(edge.to)).toContain(edge)
      if (edge.fromPort) expect(index.edgesByPort.get(edge.fromPort)).toContain(edge)
    }
  })

  it('packs parents, children, edges and kinds into dense typed arrays', () => {
    graph.nodes.forEach((node, i) => {
      expect(index.nodeIndex.get(node.id)).toBe(i)
      const parent = index.parent[i]!
      expect(parent >= 0 ? graph.nodes[parent]!.id : undefined).toBe(node.parentId)
      const children = Array.from(
        index.childList.subarray(index.childStart[i]!, index.childStart[i + 1]!),
        c => graph.nodes[c]!
      )
      expect(children).toEqual(index.children.get(node.id) ?? [])
      const edges = Array.from(
        index.edgeList.subarray(index.edgeStart[i]!, index.edgeStart[i + 1]!),
        e => graph.edges[e]!
      )
      expect(edges).toEqual(index.edgesByNode.get(node.id) ?? [])
      expect(index.descriptor[i]! >>> FLOW_NODE_KIND_SHIFT).toBe(flowNodeKindCode(node.kind))
      expect(Boolean(index.descriptor[i]! & FLOW_NODE_FREE)).toBe(
        node.kind !== 'group' && node.kind !== 'component'
      )
    })
  })

  it('walks ancestors and descendants through visual parents', () => {
    const trigger = flowNodeAtPointer(
      graph,
      '/minecraft:entity/events/demo:grow/sequence/1/trigger'
    )!
    expect(flowAncestors(graph, trigger.id).map(node => node.kind)).toEqual(['sequence', 'event'])
    expect(
      flowDescendants(graph, 'event:/minecraft:entity/events/demo:grow').map(node => node.id)
    ).toContain(trigger.id)
    expect(flowDescendants(graph, 'event:/minecraft:entity/events/demo:done')).toEqual([])
  })

  it('finds the event that owns a node, and stops on a parent cycle', () => {
    const event = graph.nodes.find(node => node.kind === 'event')!
    const owned = graph.nodes.find(node => node.parentId === event.id)!
    expect(flowOwningEvent(graph, owned.id)).toBe(event)
    expect(flowOwningEvent(graph, event.id)).toBe(event)
    const looped = { ...owned, id: 'a', parentId: 'b' }
    const nodes = [looped, { ...looped, id: 'b', parentId: 'a' }]
    expect(flowOwningEvent({ ...graph, nodes, edges: [] }, 'a')).toBeUndefined()
  })

  it('indexes visual category groups by their parent group id', () => {
    const rootGroup = graph.groups[0]!
    const visual = index.visualGroupsByParent.get(rootGroup.id) ?? []
    expect(visual.length).toBeGreaterThan(0)
    expect(visual.every(group => group.visualOnly && group.parentGroupId === rootGroup.id)).toBe(
      true
    )
  })
})

describe('computeFlowCanvasGeometry', () => {
  const graph = buildFlowGraph(ENTITY)
  const layout = defaultFlowLayout(graph)
  const geometry = computeFlowCanvasGeometry(graph, layout)

  it('measures every node, group and port once', () => {
    expect(geometry.nodes.size).toBe(graph.nodes.length)
    expect(geometry.groups.size).toBe(graph.groups.length)
    const portCount = graph.nodes.reduce((count, node) => count + (node.ports?.length ?? 0), 0)
    expect(geometry.ports.size).toBe(portCount)
  })

  it('places connector anchors on the card edge of their side', () => {
    const event = flowNodeAt(graph, 'event:/minecraft:entity/events/demo:done')!
    const rect = geometry.nodes.get(event.id)!
    const input = geometry.ports.get('port:/minecraft:entity/events/demo:done:input')!
    const output = geometry.ports.get('port:/minecraft:entity/events/demo:done:responses')!
    expect(input.side).toBe('left')
    expect(input.anchor.x).toBe(rect.x)
    expect(output.side).toBe('right')
    expect(output.anchor.x).toBe(rect.x + rect.width)
  })

  it('collapses groups to a title bar', () => {
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:adult')!
    const collapsed = computeFlowCanvasGeometry(graph, {
      ...layout,
      groups: { ...layout.groups, [group.id]: { ...layout.groups[group.id]!, collapsed: true } }
    })
    expect(collapsed.groups.get(group.id)).toMatchObject({
      width: FLOW_METRICS.groupWidth,
      height: FLOW_METRICS.groupHeaderHeight
    })
  })

  it('resolves edge endpoints from port anchors', () => {
    const edge = graph.edges.find(candidate => candidate.kind === 'event')!
    const [start, end] = flowEdgeEndpoints(geometry, edge)!
    expect(start).toEqual(geometry.ports.get(edge.fromPort!)!.anchor)
    expect(end).toEqual(geometry.ports.get(edge.toPort!)!.anchor)
  })

  it('updates only positions while cards move and matches a full rebuild', () => {
    const measure = (value: typeof geometry) => ({
      nodes: graph.nodes.map(node => value.nodes.get(node.id)),
      groups: graph.groups.map(group => value.groups.get(group.id)),
      ports: graph.nodes.flatMap(node => node.ports?.map(port => value.ports.get(port.id)) ?? [])
    })
    const event = graph.nodes.find(node => node.kind === 'event')!
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:adult')!
    const component = graph.nodes.find(node => node.groupId === group.id)!
    let previous = geometry
    for (let step = 1; step <= 3; step++) {
      const moved = translateFlowSelection(layout, graph, new Set([event.id, group.id]), {
        x: step * 1.5,
        y: -step
      })
      const next = computeFlowCanvasGeometry(graph, moved, { previous })
      expect(next.anatomy).toBe(geometry.anatomy)
      expect(measure(next)).toEqual(measure(computeFlowCanvasGeometry(graph, moved)))
      const moves = flowCanvasMoves(previous, next)!
      const still = graph.nodes.filter(node => !moves.node(node.id))
      expect(moves.node(event.id) && moves.node(group.id) && moves.node(component.id)).toBe(true)
      expect(still.map(node => next.nodes.get(node.id))).toEqual(
        still.map(node => geometry.nodes.get(node.id))
      )
      previous = next
    }
    expect(
      computeFlowCanvasGeometry(
        graph,
        { ...layout, nodes: { ...layout.nodes } },
        { previous: geometry }
      )
    ).toBe(geometry)
  })

  it('rebuilds card shapes when a group collapses or a component floats', () => {
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:adult')!
    const component = graph.nodes.find(
      node => node.kind === 'component' && node.groupId === group.id
    )!
    const collapsed = computeFlowCanvasGeometry(
      graph,
      {
        ...layout,
        groups: { ...layout.groups, [group.id]: { ...layout.groups[group.id]!, collapsed: true } }
      },
      { previous: geometry }
    )
    expect(flowCanvasMoves(geometry, collapsed)).toBeNull()
    expect(collapsed.nodes.get(component.id)!.height).toBe(FLOW_METRICS.groupHeaderHeight)

    const floating = computeFlowCanvasGeometry(
      graph,
      { ...layout, nodes: { ...layout.nodes, [component.id]: { x: 900, y: 700 } } },
      { previous: geometry, floating: new Set([component.id]) }
    )
    expect(flowCanvasMoves(geometry, floating)).toBeNull()
    expect(floating.nodes.get(component.id)).toEqual({
      ...geometry.nodes.get(component.id)!,
      x: 900,
      y: 700
    })
    expect(floating.groups.get(group.id)).toEqual(geometry.groups.get(group.id))
  })
})

describe('flow connector paths', () => {
  it('bends forward links horizontally and loops backward links outward', () => {
    expect(flowConnectorPath({ x: 0, y: 0 }, { x: 200, y: 100 })).toBe(
      'M 0 0 C 100 0, 100 100, 200 100'
    )
    const backward = flowConnectorPath({ x: 200, y: 0 }, { x: 0, y: 0 })
    expect(backward.startsWith('M 200 0 C 300 0')).toBe(true)
  })

  it('evaluates the same curve for label placement', () => {
    expect(flowConnectorPoint({ x: 0, y: 0 }, { x: 200, y: 100 }, 0)).toEqual({ x: 0, y: 0 })
    expect(flowConnectorPoint({ x: 0, y: 0 }, { x: 200, y: 100 }, 1)).toEqual({ x: 200, y: 100 })
    expect(flowConnectorPoint({ x: 0, y: 0 }, { x: 200, y: 100 }, 0.5)).toEqual({ x: 100, y: 50 })
  })

  it('combines rectangles into bounds', () => {
    expect(flowBoundsOf([])).toBeNull()
    expect(
      flowBoundsOf([
        { x: 10, y: 20, width: 5, height: 5 },
        { x: -5, y: 0, width: 10, height: 100 }
      ])
    ).toEqual({ x: -5, y: 0, width: 20, height: 100 })
  })
})
