import { describe, expect, it } from 'vite-plus/test'
import { applyFormEditToSource } from '@salpland/editor-json-form'
import { computeFlowCanvasGeometry } from './flowCanvasGeometry'
import { defaultFlowLayout, repairFlowLayout } from './flowLayouts'
import { buildFlowGraph, type FlowGraph, type FlowNode } from './flowModel'
import {
  FLOW_METRICS,
  flowGroupCardHeight,
  flowGroupReferences,
  flowNodeRows,
  flowNodeSize,
  flowPortLabel
} from './flowNodeAnatomy'

const entity = {
  'minecraft:entity': {
    description: { identifier: 'test:mob' },
    components: {
      'minecraft:health': { value: 20, max: 20 },
      'minecraft:on_hurt': { event: 'test:angry', target: 'self' }
    },
    component_groups: {
      'test:calm': { 'minecraft:movement': { value: 0.2 } },
      'test:angry': {
        'minecraft:movement': { value: 0.35 },
        'minecraft:timer': { time: 10, time_down_event: { event: 'test:calm_down' } }
      }
    },
    events: {
      'minecraft:entity_spawned': {
        randomize: [
          { weight: 90, add: { component_groups: ['test:calm'] } },
          { weight: 10, add: { component_groups: ['test:angry'] } }
        ]
      },
      'test:angry': {
        sequence: [
          {
            filters: { test: 'has_component', value: 'minecraft:is_baby', operator: '!=' },
            remove: { component_groups: ['test:calm'] },
            add: { component_groups: ['test:angry'] }
          }
        ]
      },
      'test:calm_down': {
        remove: { component_groups: ['test:angry'] },
        add: { component_groups: ['test:calm'] }
      },
      'test:empty': {}
    }
  }
}

function graph(): FlowGraph {
  return buildFlowGraph(entity, {
    componentEventPorts: new Map([
      [
        '/minecraft:entity/components/minecraft:on_hurt',
        [
          {
            pointer: '/minecraft:entity/components/minecraft:on_hurt',
            label: 'event',
            kind: 'event-response' as const
          }
        ]
      ],
      [
        '/minecraft:entity/component_groups/test:angry/minecraft:timer',
        [
          {
            pointer:
              '/minecraft:entity/component_groups/test:angry/minecraft:timer/time_down_event',
            label: 'time_down_event',
            kind: 'event-response' as const
          }
        ]
      ]
    ])
  })
}

function node(source: FlowGraph, kind: FlowNode['kind'], pointer: string): FlowNode {
  return source.nodes.find(candidate => candidate.kind === kind && candidate.pointer === pointer)!
}

describe('flow node anatomy', () => {
  it('lists randomize branches with their weights and group chips', () => {
    const source = graph()
    const randomize = node(
      source,
      'randomize',
      '/minecraft:entity/events/minecraft:entity_spawned/randomize'
    )
    const rows = flowNodeRows(source, randomize)
    const steps = rows.filter(row => row.kind === 'step')
    expect(steps.map(row => row.kind === 'step' && row.weight)).toEqual([90, 10])
    const chips = rows.flatMap(row =>
      row.kind === 'groups'
        ? row.chips.map(
            chip => `${row.ownerPointer.split('/').at(-1)}:${chip.operation}:${chip.group}`
          )
        : []
    )
    expect(chips).toEqual(['0:add:test:calm', '1:add:test:angry'])
  })

  it('shows event-level changes as add and remove rows, and an empty event as one addable row', () => {
    const source = graph()
    const calmDown = flowNodeRows(
      source,
      node(source, 'event', '/minecraft:entity/events/test:calm_down')
    )
    expect(
      calmDown
        .filter(row => row.kind === 'groups')
        .map(
          row =>
            row.kind === 'groups' &&
            `${row.operation}:${row.chips.map(chip => chip.group).join()}:${row.addable}`
        )
    ).toEqual(['add:test:calm:false', 'remove:test:angry:true'])
    const empty = flowNodeRows(
      source,
      node(source, 'event', '/minecraft:entity/events/test:empty')
    ).filter(row => row.kind === 'groups')
    expect(empty).toHaveLength(1)
    expect(empty[0]).toMatchObject({ chips: [], addable: true })
  })

  it.each(['demo:a/b', 'demo:a~1b'])('edits the literal response field %s', name => {
    const properties = { 'demo:a/b': 1, 'demo:a~1b': 2, 'demo:a': { b: 3 } }
    const event = { set_property: properties }
    const value = { 'minecraft:entity': { events: { 'demo:change': event } } }
    const source = buildFlowGraph(value)
    const response = node(source, 'response', '/minecraft:entity/events/demo:change/set_property')
    const row = flowNodeRows(source, response).find(
      row => row.kind === 'field' && row.field.name === name
    )
    if (row?.kind !== 'field') throw new Error('Missing response field')
    const edited = applyFormEditToSource(JSON.stringify(value), {
      kind: 'set',
      pointer: row.field.pointer,
      value: 4
    })
    expect(JSON.parse(edited!)['minecraft:entity'].events['demo:change'].set_property).toEqual({
      ...properties,
      [name]: 4
    })
  })

  it('puts step condition fields and its group changes on the gate card', () => {
    const source = graph()
    const gate = node(source, 'filter', '/minecraft:entity/events/test:angry/sequence/0/filters')
    const rows = flowNodeRows(source, gate)
    expect(
      rows
        .filter(row => row.kind === 'field')
        .map(row => row.kind === 'field' && `${row.field.name}=${String(row.field.value)}`)
    ).toEqual(['subject=self', 'operator=!=', 'value=minecraft:is_baby'])
    expect(
      rows.filter(row => row.kind === 'groups').map(row => row.kind === 'groups' && row.operation)
    ).toEqual(['add', 'remove'])
  })

  it('sizes cards from their rows', () => {
    const source = graph()
    const event = node(source, 'event', '/minecraft:entity/events/test:calm_down')
    const rows = flowNodeRows(source, event).length
    expect(flowNodeSize(event, source).height).toBe(
      FLOW_METRICS.headerHeight + FLOW_METRICS.bodyPadding * 2 + rows * FLOW_METRICS.rowHeight
    )
  })

  it('anchors pins at the center of their row on the card edge', () => {
    const source = graph()
    const layout = defaultFlowLayout(source)
    const geometry = computeFlowCanvasGeometry(source, layout)
    const event = node(source, 'event', '/minecraft:entity/events/test:calm_down')
    const rect = geometry.nodes.get(event.id)!
    const input = geometry.ports.get(event.ports!.find(port => port.direction === 'input')!.id)!
    expect(input.anchor).toEqual({
      x: rect.x,
      y: rect.y + FLOW_METRICS.headerHeight + FLOW_METRICS.bodyPadding + FLOW_METRICS.rowHeight / 2
    })
    const output = geometry.ports.get(event.ports!.find(port => port.label === 'Responses')!.id)!
    expect(output.anchor.x).toBe(rect.x + rect.width)
  })

  it('stacks components inside their group card with pins on the card edge', () => {
    const source = graph()
    const layout = defaultFlowLayout(source)
    const geometry = computeFlowCanvasGeometry(source, layout)
    const angry = source.groups.find(group => group.pointer.endsWith('/test:angry'))!
    const card = geometry.groups.get(angry.id)!
    expect(card.height).toBe(flowGroupCardHeight(source, angry))
    const movement = geometry.nodes.get(
      node(source, 'component', '/minecraft:entity/component_groups/test:angry/minecraft:movement')
        .id
    )!
    const timer = node(
      source,
      'component',
      '/minecraft:entity/component_groups/test:angry/minecraft:timer'
    )
    const timerRect = geometry.nodes.get(timer.id)!
    expect(movement.y).toBe(card.y + FLOW_METRICS.groupHeaderHeight + FLOW_METRICS.groupPadding)
    expect(timerRect.y).toBe(movement.y + movement.height)
    const pin = geometry.ports.get(timer.ports![0]!.id)!
    expect(pin.anchor).toEqual({
      x: card.x + card.width - FLOW_METRICS.groupPadding,
      y: timerRect.y + FLOW_METRICS.componentRowHeight + FLOW_METRICS.componentPinHeight / 2
    })
  })

  it('formats nested port paths as readable labels', () => {
    expect(flowPortLabel({ label: 'triggers/0/event', kind: 'event-response' })).toBe('triggers')
    expect(flowPortLabel({ label: 'time_down_event', kind: 'event-response' })).toBe(
      'time down event'
    )
  })
})

describe('flow layout', () => {
  it('places cards in one column and event chains to their right without overlaps', () => {
    const source = graph()
    const layout = defaultFlowLayout(source)
    const geometry = computeFlowCanvasGeometry(source, layout)
    const cards = source.groups
      .filter(group => !group.visualOnly)
      .map(group => geometry.groups.get(group.id)!)
    expect(new Set(cards.map(card => card.x)).size).toBe(1)
    const cardRight = Math.max(...cards.map(card => card.x + card.width))
    const free = source.nodes.filter(item => item.kind !== 'group' && item.kind !== 'component')
    for (const event of free.filter(item => item.kind === 'event'))
      expect(geometry.nodes.get(event.id)!.x).toBeGreaterThan(cardRight)
    const rects = free.map(item => geometry.nodes.get(item.id)!)
    for (const [index, rect] of rects.entries()) {
      for (const other of rects.slice(index + 1)) {
        const overlap =
          rect.x < other.x + other.width &&
          rect.x + rect.width > other.x &&
          rect.y < other.y + other.height &&
          rect.y + rect.height > other.y
        expect(overlap).toBe(false)
      }
    }
  })

  it('orders cards root first, then by first event reference', () => {
    const source = graph()
    const layout = defaultFlowLayout(source)
    const ordered = source.groups
      .filter(group => !group.visualOnly)
      .sort((a, b) => layout.groups[a.id]!.y - layout.groups[b.id]!.y)
      .map(group => group.label)
    expect(ordered).toEqual(['Root components', 'Group · test:calm', 'Group · test:angry'])
  })
})

describe('flow layout repair', () => {
  it('restacks cards that grew into each other after pins appeared', () => {
    // Positions saved before the language server added trigger pins to components.
    const portless = buildFlowGraph(entity)
    const before = defaultFlowLayout(portless)
    const old = computeFlowCanvasGeometry(portless, before)
    const groups: typeof before.groups = {}
    let top = 40
    for (const group of portless.groups.filter(candidate => !candidate.visualOnly)) {
      groups[group.id] = { x: 40, y: top }
      top += old.groups.get(group.id)!.height
    }
    const source = graph()
    const repaired = repairFlowLayout(source, { ...before, nodes: {}, groups })
    const geometry = computeFlowCanvasGeometry(source, repaired)
    const rects = source.groups
      .filter(group => !group.visualOnly)
      .map(group => geometry.groups.get(group.id)!)
      .sort((a, b) => a.y - b.y)
    for (let index = 1; index < rects.length; index++)
      expect(rects[index]!.y).toBeGreaterThanOrEqual(rects[index - 1]!.y + rects[index - 1]!.height)
  })
})

describe('group back links', () => {
  it('lists the events that add or remove a group, once each', () => {
    const source = graph()
    const calm = source.groups.find(group => group.pointer.endsWith('/test:calm'))!
    const references = flowGroupReferences(source, calm).map(
      entry => `${entry.operation}:${entry.event}`
    )
    expect(references.sort()).toEqual(
      ['add:minecraft:entity_spawned', 'add:test:calm_down', 'remove:test:angry'].sort()
    )
    expect(flowGroupCardHeight(source, calm)).toBe(
      FLOW_METRICS.groupHeaderHeight +
        FLOW_METRICS.groupPadding * 2 +
        FLOW_METRICS.componentRowHeight +
        FLOW_METRICS.groupFooterHeight
    )
  })
})
