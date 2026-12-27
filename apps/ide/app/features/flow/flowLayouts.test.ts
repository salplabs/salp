import { describe, expect, it } from 'vitest'
import {
  flowNodeSize,
  buildFlowGraph,
  computeFlowCanvasGeometry,
  FLOW_LAYOUT_VERSION,
  FLOW_METRICS,
  defaultFlowLayout,
  flowGroupCardHeight,
  flowLayoutHasNodeOcclusion,
  parseFlowLayoutDocument,
  preserveFlowLayoutPositions,
  renameFlowLayoutPointer,
  repairFlowLayout,
  serializeFlowLayoutDocument
} from '@salpland/editor-flow'

describe('flow layout sidecar', () => {
  it('round-trips positions, viewport, collapsed groups, and detached drafts', () => {
    const source = serializeFlowLayoutDocument({
      'packs/entities/demo.json': {
        viewport: { x: 12, y: -4, scale: 1.5 },
        nodes: { 'component:/foo': { x: 10, y: 20 } },
        groups: { 'group:/bar': { x: 30, y: 40, collapsed: true } },
        collapsedNodes: { 'event:/events/demo': true },
        draftNodes: [
          { id: 'draft-1', name: 'run_command', label: 'Run command', value: { command: 'say hi' } }
        ]
      }
    })
    const parsed = parseFlowLayoutDocument(source)
    expect(parsed.version).toBe(FLOW_LAYOUT_VERSION)
    expect(parsed.layouts['packs/entities/demo.json']).toEqual({
      viewport: { x: 12, y: -4, scale: 1.5 },
      nodes: { 'component:/foo': { x: 10, y: 20 } },
      groups: { 'group:/bar': { x: 30, y: 40, collapsed: true } },
      collapsedNodes: { 'event:/events/demo': true },
      draftNodes: [
        { id: 'draft-1', name: 'run_command', label: 'Run command', value: { command: 'say hi' } }
      ]
    })
  })

  it('drops malformed positions while retaining a valid layout', () => {
    const parsed = parseFlowLayoutDocument(
      JSON.stringify({
        version: FLOW_LAYOUT_VERSION,
        layouts: {
          'demo.json': {
            viewport: { scale: -1 },
            nodes: { good: { x: 1, y: 2 }, bad: { x: '1', y: 2 } },
            groups: { group: { x: 3, y: 4, collapsed: false } }
          }
        }
      })
    )
    expect(parsed.layouts['demo.json']?.viewport).toEqual({ x: 0, y: 0, scale: 1 })
    expect(parsed.layouts['demo.json']?.nodes).toEqual({ good: { x: 1, y: 2 } })
    expect(parsed.layouts['demo.json']?.groups.group?.collapsed).toBe(false)
  })

  it.each([{ value: null }, { value: [] }, { value: 'layout' }, { value: 42 }, { value: false }])(
    'rejects a malformed per-file layout instead of silently dropping it: $value',
    ({ value }) => {
      const source = JSON.stringify({
        version: 1,
        layouts: { 'valid.json': defaultFlowLayout(), 'broken.json': value }
      })

      expect(() => parseFlowLayoutDocument(source)).toThrow(
        'Flow layout for "broken.json" must be an object.'
      )
    }
  )

  it('creates a layout from graph defaults, migrates version 1 and rejects unknown versions', () => {
    const layout = defaultFlowLayout({
      rootPointer: '',
      errors: [],
      nodes: [
        {
          id: 'a',
          kind: 'component',
          label: 'A',
          pointer: '/a',
          value: {},
          x: 2,
          y: 3,
          color: '#fff'
        }
      ],
      edges: [],
      groups: [{ id: 'g', label: 'G', pointer: '/g', nodeIds: [], x: 4, y: 5 }]
    })
    expect(layout.groups.g).toEqual({ x: 40, y: 40 })
    const legacy = parseFlowLayoutDocument(
      JSON.stringify({
        version: 1,
        layouts: {
          'a.json': {
            viewport: { x: 5, y: 6, scale: 0.5 },
            nodes: { 'event:/events/a': { x: 1, y: 2 } },
            groups: { 'group:/g': { x: 3, y: 4 } },
            collapsedNodes: { 'event:/events/a': true },
            draftNodes: [{ id: 'd', name: 'run_command', label: 'Run command', value: {} }]
          }
        }
      })
    )
    expect(legacy.version).toBe(FLOW_LAYOUT_VERSION)
    expect(legacy.layouts['a.json']).toMatchObject({
      viewport: { x: 5, y: 6, scale: 0.5 },
      nodes: {},
      groups: {},
      collapsedNodes: { 'event:/events/a': true },
      draftNodes: [{ id: 'd' }]
    })
    expect(() => parseFlowLayoutDocument('{"version":99,"layouts":{}}')).toThrow(
      /unsupported format/
    )
  })

  it('stacks dense component groups as rows inside one sized card', () => {
    const graph = {
      rootPointer: '',
      errors: [],
      nodes: Array.from({ length: 9 }, (_, index) => ({
        id: `component:${index}`,
        kind: 'component' as const,
        label: `Component ${index}`,
        pointer: `/components/${index}`,
        value: {},
        parentId: 'group:root',
        groupId: 'group:root',
        x: 0,
        y: 0,
        color: '#fff'
      })),
      edges: [],
      groups: [
        {
          id: 'group:root',
          label: 'Root components',
          pointer: '/components',
          nodeIds: Array.from({ length: 9 }, (_, index) => `component:${index}`),
          x: 0,
          y: 0
        }
      ]
    }
    const layout = defaultFlowLayout(graph)
    const geometry = computeFlowCanvasGeometry(graph, layout)
    const card = geometry.groups.get('group:root')!
    expect(layout.groups['group:root']).toEqual({ x: 40, y: 40 })
    expect(card.height).toBe(flowGroupCardHeight(graph, graph.groups[0]!))
    for (let index = 0; index < 9; index++) {
      expect(geometry.nodes.get(`component:${index}`)).toMatchObject({
        x: 40 + FLOW_METRICS.groupPadding,
        y:
          40 +
          FLOW_METRICS.groupHeaderHeight +
          FLOW_METRICS.groupPadding +
          index * FLOW_METRICS.componentRowHeight
      })
    }
    expect(
      geometry.nodes.get('component:8')!.y + FLOW_METRICS.componentRowHeight
    ).toBeLessThanOrEqual(card.y + card.height)
  })

  it('stacks unconnected group cards without overlap', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        component_groups: {
          'demo:wide': {
            'minecraft:health': {},
            'minecraft:movement': {},
            'minecraft:collision_box': {},
            'minecraft:scale': {},
            'minecraft:physics': {}
          },
          'demo:small': { 'minecraft:push_through': {} }
        }
      }
    })
    const layout = defaultFlowLayout(graph)
    const wide = graph.groups.find(group => group.label === 'Group · demo:wide')!
    const small = graph.groups.find(group => group.label === 'Group · demo:small')!

    expect(layout.groups[small.id]!.x).toBe(layout.groups[wide.id]!.x)
    expect(layout.groups[small.id]!.y).toBeGreaterThanOrEqual(
      layout.groups[wide.id]!.y + flowGroupCardHeight(graph, wide) + 40
    )
  })

  it('puts group cards first and each event chain to their right', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        components: { 'minecraft:health': { value: 20 } },
        component_groups: { 'demo:ready': { 'minecraft:movement': { value: 0.2 } } },
        events: {
          'demo:go': {
            sequence: [
              { add: { component_groups: ['demo:ready'] } },
              { queue_command: { command: ['say ready'] } }
            ]
          }
        }
      }
    })
    const layout = defaultFlowLayout(graph)
    const root = graph.groups[0]!
    const event = graph.nodes.find(node => node.kind === 'event')!
    const response = graph.nodes.find(node => node.summary === 'queue_command')!
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:ready')!

    expect(layout.groups[root.id]!.y).toBeLessThan(layout.groups[group.id]!.y)
    expect(layout.groups[group.id]!.x).toBe(layout.groups[root.id]!.x)
    expect(layout.nodes[event.id]!.x).toBeGreaterThan(
      layout.groups[root.id]!.x + FLOW_METRICS.groupWidth
    )
    expect(layout.nodes[response.id]!.x).toBeGreaterThan(layout.nodes[event.id]!.x)
    expect(flowLayoutHasNodeOcclusion(layout, graph)).toBe(false)
  })

  it('repairs saved positions that put a group title over a response node', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        components: { 'minecraft:health': { value: 20 } },
        component_groups: { 'demo:ready': {} },
        events: { 'demo:go': { add: { component_groups: ['demo:ready'] } } }
      }
    })
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:ready')!
    const event = graph.nodes.find(node => node.kind === 'event')!
    const broken = defaultFlowLayout(graph)
    const eventPosition = broken.nodes[event.id]!
    broken.groups[group.id] = { ...eventPosition }
    broken.nodes[group.id] = { ...eventPosition }

    expect(flowLayoutHasNodeOcclusion(broken, graph)).toBe(true)
    const repaired = repairFlowLayout(graph, broken)

    expect(flowLayoutHasNodeOcclusion(repaired, graph)).toBe(false)
  })

  it('places the primary component card in view before panning', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': { components: { 'minecraft:home': {} } }
    })
    const layout = defaultFlowLayout(graph)
    const card = computeFlowCanvasGeometry(graph, layout).groups.get(graph.groups[0]!.id)!
    expect(card.x).toBeGreaterThanOrEqual(0)
    expect(card.y).toBeGreaterThanOrEqual(0)
    expect(card.y + card.height).toBeLessThanOrEqual(600)
    expect(card.x + card.width - 800).toBeLessThanOrEqual(0)
  })

  it('sizes collapsed cards to their header', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': { component_groups: { 'demo:a': { 'minecraft:health': {} } } }
    })
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:a')!
    expect(flowGroupCardHeight(graph, group, true)).toBe(FLOW_METRICS.groupHeaderHeight)
    expect(flowGroupCardHeight(graph, group)).toBe(
      FLOW_METRICS.groupHeaderHeight +
        FLOW_METRICS.groupPadding * 2 +
        FLOW_METRICS.componentRowHeight
    )
  })
})

describe('preserveFlowLayoutPositions', () => {
  it('keeps existing node and group positions when a connection rebuilds the graph', () => {
    const layout = {
      viewport: { x: 0, y: 0, scale: 1 },
      nodes: { event: { x: 900, y: 50 }, component: { x: 100, y: 120 }, added: { x: 20, y: 20 } },
      groups: { root: { x: 40, y: 40 }, added: { x: 500, y: 500 } }
    }
    const restored = preserveFlowLayoutPositions(layout, {
      nodes: { event: { x: 910, y: 60 }, component: { x: 120, y: 140 }, removed: { x: 1, y: 1 } },
      groups: { root: { x: 45, y: 45 }, removed: { x: 1, y: 1 } }
    })
    expect(restored.nodes.event).toEqual({ x: 910, y: 60 })
    expect(restored.nodes.component).toEqual({ x: 120, y: 140 })
    expect(restored.nodes.added).toEqual({ x: 20, y: 20 })
    expect(restored.groups.root).toEqual({ x: 45, y: 45 })
    expect(restored.groups.added).toEqual({ x: 500, y: 500 })
  })
})

describe('renameFlowLayoutPointer', () => {
  it('retains group and descendant positions, collapse state, viewport, and drafts', () => {
    const previous = '/minecraft:entity/component_groups/demo:adult'
    const next = '/minecraft:entity/component_groups/demo:grown'
    const layout = {
      viewport: { x: 120, y: -30, scale: 0.8 },
      nodes: {
        [`group:${previous}`]: { x: 300, y: 400 },
        [`component:${previous}/minecraft:timer`]: { x: 320, y: 470 },
        [`response:${previous}/minecraft:timer/time_down_event`]: { x: 510, y: 470 },
        'event:/minecraft:entity/events/demo:go': { x: 50, y: 100 }
      },
      groups: { [`group:${previous}`]: { x: 300, y: 400, collapsed: true } },
      collapsedNodes: {
        [`component:${previous}/minecraft:timer`]: true,
        [`response:${previous}/minecraft:timer/time_down_event`]: false
      },
      draftNodes: [{ id: 'draft-1', name: 'trigger', label: 'Trigger', value: { event: '' } }]
    }

    const renamed = renameFlowLayoutPointer(layout, previous, next)

    expect(renamed).toEqual({
      viewport: layout.viewport,
      nodes: {
        [`group:${next}`]: { x: 300, y: 400 },
        [`component:${next}/minecraft:timer`]: { x: 320, y: 470 },
        [`response:${next}/minecraft:timer/time_down_event`]: { x: 510, y: 470 },
        'event:/minecraft:entity/events/demo:go': { x: 50, y: 100 }
      },
      groups: { [`group:${next}`]: { x: 300, y: 400, collapsed: true } },
      collapsedNodes: {
        [`component:${next}/minecraft:timer`]: true,
        [`response:${next}/minecraft:timer/time_down_event`]: false
      },
      draftNodes: layout.draftNodes
    })
    expect(layout.nodes[`group:${previous}`]).toEqual({ x: 300, y: 400 })
    expect(layout.groups[`group:${previous}`]?.collapsed).toBe(true)
    expect(layout.collapsedNodes[`component:${previous}/minecraft:timer`]).toBe(true)
  })

  it('matches complete pointer segments, not similar names or escaped child-like names', () => {
    const previous = '/events/demo:go'
    const layout = {
      viewport: { x: 0, y: 0, scale: 1 },
      nodes: {
        'event:/events/demo:go': { x: 10, y: 20 },
        'response:/events/demo:go/sequence/0/trigger': { x: 30, y: 40 },
        'event:/events/demo:going': { x: 50, y: 60 },
        'event:/events/demo:go~1child': { x: 70, y: 80 },
        'response:/other/events/demo:go': { x: 90, y: 100 }
      },
      groups: {},
      collapsedNodes: { 'event:/events/demo:going': true, 'event:/events/demo:go': false }
    }

    expect(renameFlowLayoutPointer(layout, previous, '/events/demo:ready')).toEqual({
      ...layout,
      nodes: {
        'event:/events/demo:ready': { x: 10, y: 20 },
        'response:/events/demo:ready/sequence/0/trigger': { x: 30, y: 40 },
        'event:/events/demo:going': { x: 50, y: 60 },
        'event:/events/demo:go~1child': { x: 70, y: 80 },
        'response:/other/events/demo:go': { x: 90, y: 100 }
      },
      collapsedNodes: { 'event:/events/demo:going': true, 'event:/events/demo:ready': false }
    })
  })
})

describe('filter-aware layout geometry', () => {
  it('keeps cards, component rows and component filter trees apart', () => {
    const filters = {
      all_of: [
        {
          test: 'has_equipment',
          subject: 'self',
          domain: 'hand',
          value: 'minecraft:diamond_sword'
        },
        { test: 'is_family', value: 'x'.repeat(250) }
      ]
    }
    const components = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`component${i}`, { filters }])
    )
    const graph = buildFlowGraph({
      components,
      component_groups: { groupA: components, groupB: components },
      events: { go: { filters } }
    })
    const layout = defaultFlowLayout(graph)
    const nodes = graph.nodes.filter(node => node.kind !== 'group')
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!
      const pa = layout.nodes[a.id]!
      const sa = flowNodeSize(a, graph)
      for (const b of nodes.slice(i + 1)) {
        const pb = layout.nodes[b.id]!
        const sb = flowNodeSize(b, graph)
        const overlap =
          pa.x < pb.x + sb.width &&
          pa.x + sa.width > pb.x &&
          pa.y < pb.y + sb.height &&
          pa.y + sa.height > pb.y
        expect(overlap, `${a.pointer} overlaps ${b.pointer}`).toBe(false)
      }
    }
    expect(flowLayoutHasNodeOcclusion(layout, graph)).toBe(false)
  })

  it('pushes overlapping filter cards apart', () => {
    const graph = buildFlowGraph({
      events: {
        go: {
          filters: {
            all_of: [
              {
                test: 'has_equipment',
                subject: 'other',
                domain: 'hand',
                operator: '==',
                value: 'minecraft:stone'
              },
              { test: 'is_baby', value: true }
            ]
          }
        }
      }
    })
    const filters = graph.nodes.filter(node => node.kind === 'filter')
    const first = filters[1]!
    const second = filters[2]!
    const initial = defaultFlowLayout(graph)
    initial.nodes[first.id] = { x: 500, y: 200 }
    initial.nodes[second.id] = { x: 500, y: 288 }
    const repaired = repairFlowLayout(graph, initial)
    expect(repaired.nodes[second.id]!.y).toBeGreaterThanOrEqual(
      repaired.nodes[first.id]!.y + flowNodeSize(first, graph).height
    )
  })
})

it('lays event-definition conditions before the event and keeps logical members clear of its flow line', () => {
  const graph = buildFlowGraph({
    events: {
      go: {
        filters: {
          all_of: [
            { test: 'is_baby', value: true },
            { test: 'actor_health', value: 5 }
          ]
        },
        queue_command: { command: ['say hi'] }
      }
    }
  })
  const layout = defaultFlowLayout(graph)
  const gate = graph.nodes.find(node => node.pointer === '/events/go/filters')!
  const event = graph.nodes.find(node => node.kind === 'event')!
  expect(layout.nodes[gate.id]!.x + flowNodeSize(gate, graph).width).toBeLessThan(
    layout.nodes[event.id]!.x
  )
  expect(layout.nodes[gate.id]!.y).toBe(layout.nodes[event.id]!.y)
  const members = graph.nodes.filter(node => node.parentId === gate.id)
  expect(
    members.every(
      node =>
        layout.nodes[node.id]!.y >= layout.nodes[gate.id]!.y + flowNodeSize(gate, graph).height
    )
  ).toBe(true)
})
