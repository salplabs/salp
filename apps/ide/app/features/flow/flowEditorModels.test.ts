import { describe, expect, it, vi } from 'vitest'
import { buildFlowGraph, defaultFlowLayout, flowNodeAt } from '@salpland/editor-flow'
import { alignFlowNodes, snapFlowDelta } from '@salpland/editor-flow'
import { extendFlowLayout, mergeFlowLayout, revealFlowNode } from './flowLayoutReconcile'
import {
  flowEntityStats,
  flowEventGroupChanges,
  flowEventResponseCount,
  flowEventTriggers,
  flowGroupReferences,
  flowNodeName
} from './flowInspectorModel'
import {
  buildFlowContextMenu,
  type FlowContextMenuActions,
  type FlowContextMenuState
} from './flowContextMenu'
import { fitFlowViewport, visibleFlowWorldRect, zoomFlowViewportTo } from '@salpland/editor-flow'

const ENTITY = {
  'minecraft:entity': {
    components: {
      'minecraft:damage_sensor': {
        triggers: {
          on_damage: { filters: { test: 'is_family', value: 'player' }, event: 'demo:angry' }
        }
      }
    },
    component_groups: { angry: {}, calm: {} },
    events: {
      'demo:angry': {
        add: { component_groups: ['angry'] },
        remove: { component_groups: ['calm'] }
      },
      'demo:calm': {
        sequence: [{ add: { component_groups: ['calm'] } }, { trigger: 'demo:angry' }]
      }
    }
  }
}

describe('alignment and snapping', () => {
  const rects = new Map([
    ['a', { x: 10, y: 0, width: 100, height: 50 }],
    ['b', { x: 40, y: 100, width: 100, height: 80 }],
    ['c', { x: 400, y: 30, width: 100, height: 50 }]
  ])
  const layout = { ...defaultFlowLayout(), nodes: {} }

  it('aligns edges and centers', () => {
    expect(alignFlowNodes(layout, rects, ['a', 'b'], 'left').nodes).toEqual({
      a: { x: 10, y: 0 },
      b: { x: 10, y: 100 }
    })
    expect(alignFlowNodes(layout, rects, ['a', 'b'], 'bottom').nodes).toEqual({
      a: { x: 10, y: 130 },
      b: { x: 40, y: 100 }
    })
    expect(alignFlowNodes(layout, rects, ['a', 'b'], 'middle').nodes.a).toEqual({ x: 10, y: 65 })
  })

  it('distributes with equal gaps and needs three items', () => {
    expect(alignFlowNodes(layout, rects, ['a', 'b'], 'distribute-horizontal')).toBe(layout)
    const distributed = alignFlowNodes(
      layout,
      rects,
      ['c', 'a', 'b'],
      'distribute-horizontal'
    ).nodes
    expect(distributed).toEqual({ a: { x: 10, y: 0 }, b: { x: 205, y: 100 }, c: { x: 400, y: 30 } })
  })

  it('snaps the dragged origin to the grid', () => {
    expect(snapFlowDelta({ x: 13, y: 7 }, { x: 30, y: 2 })).toEqual({ x: 27, y: -7 })
  })
})

describe('layout reconciliation', () => {
  const graph = buildFlowGraph(ENTITY)

  it('merges stored positions over defaults and reports repairs', () => {
    const generated = defaultFlowLayout(graph)
    const angry = 'event:/minecraft:entity/events/demo:angry'
    const calm = 'event:/minecraft:entity/events/demo:calm'
    const position = { x: -2000, y: -2000 }
    const stored = { ...generated, nodes: { [angry]: position } }
    expect(mergeFlowLayout(graph, stored, []).layout.nodes[angry]).toEqual(position)
    const stacked = { ...generated, nodes: { [angry]: position, [calm]: position } }
    expect(mergeFlowLayout(graph, stacked, []).repaired).toBe(true)
    expect(mergeFlowLayout(graph, undefined, []).repaired).toBe(false)
  })

  it('places only missing items and reveals their collapsed ancestors', () => {
    const layout = defaultFlowLayout(graph)
    expect(
      extendFlowLayout(graph, layout, { x: 0, y: 0, scale: 1 }, { width: 800, height: 600 })
    ).toBeNull()
    const event = flowNodeAt(graph, 'event:/minecraft:entity/events/demo:calm')!
    const sequence = graph.nodes.find(node => node.kind === 'sequence')!
    const { [sequence.id]: _removed, ...nodes } = layout.nodes
    const extended = extendFlowLayout(
      graph,
      { ...layout, nodes, collapsedNodes: { [event.id]: true } },
      { x: 0, y: 0, scale: 1 },
      { width: 800, height: 600 }
    )
    expect(extended?.nodes[sequence.id]).toBeDefined()
    expect(extended?.collapsedNodes?.[event.id]).toBeUndefined()
  })

  it('reveals a node hidden inside a collapsed branch', () => {
    const layout = defaultFlowLayout(graph)
    const event = flowNodeAt(graph, 'event:/minecraft:entity/events/demo:calm')!
    const trigger = graph.nodes.find(node => node.pointer.endsWith('sequence/1/trigger'))!
    expect(revealFlowNode(graph, layout, trigger.id)).toBeNull()
    expect(
      revealFlowNode(graph, { ...layout, collapsedNodes: { [event.id]: true } }, trigger.id)
        ?.collapsedNodes
    ).toEqual({})
  })
})

describe('inspector model', () => {
  const graph = buildFlowGraph(ENTITY)
  const angry = 'event:/minecraft:entity/events/demo:angry'
  const calm = 'event:/minecraft:entity/events/demo:calm'

  it('lists everything that triggers an event, resolving condition gates to their owner', () => {
    const triggers = flowEventTriggers(graph, angry)
    expect(triggers.map(reference => reference.label).sort()).toEqual([
      'minecraft:damage_sensor',
      'trigger'
    ])
    expect(triggers.find(reference => reference.label === 'trigger')?.detail).toContain(
      'in demo:calm'
    )
  })

  it('summarizes group changes in both directions', () => {
    expect(
      flowEventGroupChanges(graph, angry).map(change => `${change.detail} ${change.label}`)
    ).toEqual(['add angry', 'remove calm'])
    expect(
      flowGroupReferences(graph, 'group:/minecraft:entity/component_groups/calm')
        .map(reference => `${reference.label} ${reference.detail}`)
        .sort()
    ).toEqual(['demo:angry remove', 'demo:calm add'])
    expect(flowEventResponseCount(graph, calm)).toBe(2)
  })

  it('counts entity contents and names nodes by identifier', () => {
    expect(flowEntityStats(graph, 3)).toEqual({ components: 1, groups: 2, events: 2, drafts: 3 })
    expect(flowNodeName(flowNodeAt(graph, 'group:/minecraft:entity/component_groups/angry'))).toBe(
      'angry'
    )
    expect(flowNodeName(undefined)).toBe('Unknown')
  })
})

describe('context menu', () => {
  const state: FlowContextMenuState = {
    editable: true,
    snapToGrid: true,
    hasClipboard: false,
    selectionSize: 3,
    alignableCount: 3,
    canDuplicate: false,
    canCopy: true,
    canDelete: true,
    canDeleteEdge: true,
    collapsed: false,
    collapsible: true
  }
  const actions = new Proxy({}, { get: () => vi.fn() }) as FlowContextMenuActions

  it('offers creation, clipboard and view commands on the canvas', () => {
    const labels = buildFlowContextMenu({ kind: 'canvas' }, state, actions)
      .flat()
      .map(item => `${item.label}${item.disabled ? ' (disabled)' : ''}`)
    expect(labels).toContain('Add node…')
    expect(labels).toContain('Paste (disabled)')
    expect(labels).toContain('Disable snap to grid')
  })

  it('adds alignment for multi-selections and disables editing in read-only documents', () => {
    const event = buildFlowGraph(ENTITY).nodes.find(node => node.kind === 'event')
    const items = buildFlowContextMenu(
      { kind: 'node', node: event, group: undefined },
      { ...state, editable: false },
      actions
    ).flat()
    expect(items.map(item => item.label)).toEqual(
      expect.arrayContaining([
        'Inspect',
        'Focus selection',
        'Rename event…',
        'Collapse branch',
        'Distribute vertically',
        'Delete 3 nodes'
      ])
    )
    expect(items.find(item => item.label === 'Align left')?.disabled).toBe(true)
  })

  it('toggles a group connection operation from the edge menu', () => {
    const changeEdgeOperation = vi.fn()
    const edge = buildFlowGraph(ENTITY).edges.find(candidate => candidate.label === 'add')
    const [[toggle]] = buildFlowContextMenu({ kind: 'edge', edge }, state, {
      ...actions,
      changeEdgeOperation
    }) as [[{ label: string; onSelect: () => void }]]
    expect(toggle.label).toBe('Change to remove')
    toggle.onSelect()
    expect(changeEdgeOperation).toHaveBeenCalledWith('remove')
  })
})

describe('viewport helpers', () => {
  it('zooms around an anchor and fits bounds without over-magnifying', () => {
    expect(zoomFlowViewportTo({ x: 0, y: 0, scale: 1 }, 2, { x: 100, y: 100 })).toEqual({
      x: -100,
      y: -100,
      scale: 2
    })
    expect(
      fitFlowViewport({ x: 0, y: 0, width: 10, height: 10 }, { width: 800, height: 600 }).scale
    ).toBe(1.25)
    expect(
      fitFlowViewport({ x: 0, y: 0, width: 100_000, height: 100 }, { width: 800, height: 600 })
        .scale
    ).toBe(0.1)
  })

  it('reports the visible world rectangle', () => {
    expect(
      visibleFlowWorldRect({ x: -100, y: 50, scale: 2 }, { width: 400, height: 200 }, 10)
    ).toEqual({ x: 45, y: -30, width: 210, height: 110 })
  })
})
