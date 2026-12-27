import { describe, expect, it } from 'vitest'
import { buildFlowGraph, type FlowEventResponseCatalogEntry } from '@salpland/editor-flow'
import {
  flowQuickAddContextForPort,
  flowQuickAddScore,
  flowQuickAddSections,
  type FlowQuickAddSources
} from './flowQuickAdd'

function entry(name: string, label: string, description = name): FlowEventResponseCatalogEntry {
  return { name, label, description, value: {} }
}

const SOURCES: FlowQuickAddSources = {
  components: [
    ['minecraft:health', {}],
    ['minecraft:behavior.float', {}]
  ],
  builtInEvents: ['minecraft:entity_spawned', 'minecraft:entity_born'],
  events: [{ id: 'event:/minecraft:entity/events/demo:go', summary: 'demo:go' }],
  groups: [{ id: 'group:/minecraft:entity/component_groups/adult', name: 'adult' }],
  responses: [entry('queue_command', 'Queue Command'), entry('trigger', 'Trigger')],
  filters: [entry('filters', 'Is Baby', 'is_baby'), entry('filters', 'All Of', 'all_of')]
}

describe('flowQuickAddScore', () => {
  it('ranks prefixes above word matches, substrings and abbreviations', () => {
    expect(flowQuickAddScore('minecraft:health', 'hea')).toBe(4)
    expect(flowQuickAddScore('behavior.float', 'flo')).toBe(3)
    expect(flowQuickAddScore('queue_command', 'mman')).toBe(2)
    expect(flowQuickAddScore('queue_command', 'qcd')).toBe(1)
    expect(flowQuickAddScore('queue_command', 'zzz')).toBe(0)
  })
})

describe('flowQuickAddSections', () => {
  it('lists every kind of item for an unscoped palette', () => {
    expect(flowQuickAddSections(SOURCES, '', 'any').map(section => section.id)).toEqual([
      'events',
      'responses',
      'filters',
      'components'
    ])
  })

  it('offers to create a typed event and lists existing ones when wiring a trigger', () => {
    const [events] = flowQuickAddSections(SOURCES, 'demo:new', 'event')
    expect(events?.items[0]).toMatchObject({
      kind: 'event',
      name: 'demo:new',
      detail: 'Create event'
    })
    const existing = flowQuickAddSections(SOURCES, 'demo:go', 'event')[0]!.items
    expect(existing[0]).toMatchObject({ existingId: 'event:/minecraft:entity/events/demo:go' })
    expect(existing.some(item => item.detail === 'Create event')).toBe(false)
  })

  it('scopes response hubs: sequences take responses, events also take conditions', () => {
    expect(flowQuickAddSections(SOURCES, '', 'response').map(section => section.id)).toEqual([
      'responses'
    ])
    expect(flowQuickAddSections(SOURCES, '', 'event-response').map(section => section.id)).toEqual([
      'responses',
      'filters'
    ])
    expect(flowQuickAddSections(SOURCES, '', 'filter').map(section => section.id)).toEqual([
      'filters'
    ])
  })

  it('offers existing groups and group creation for add/remove wires', () => {
    const [groups] = flowQuickAddSections(SOURCES, 'baby', 'group')
    expect(groups?.items.map(item => item.detail)).toEqual(['Create component group'])
    const partial = flowQuickAddSections(SOURCES, 'adu', 'group')[0]!.items
    expect(partial[0]).toMatchObject({
      existingId: 'group:/minecraft:entity/component_groups/adult'
    })
    expect(partial.at(-1)).toMatchObject({ detail: 'Create component group', name: 'adu' })
  })
})

describe('flowQuickAddContextForPort', () => {
  const graph = buildFlowGraph({
    'minecraft:entity': { events: { go: { sequence: [{ trigger: 'go' }] } } }
  })
  const portById = (id: string) => {
    const node = graph.nodes.find(candidate => candidate.ports?.some(port => port.id === id))!
    return [node, node.ports!.find(port => port.id === id)!] as const
  }

  it('maps output ports to the palette that can complete them', () => {
    expect(
      flowQuickAddContextForPort(...portById('port:/minecraft:entity/events/go:responses'))
    ).toBe('event-response')
    expect(
      flowQuickAddContextForPort(...portById('port:/minecraft:entity/events/go/sequence:responses'))
    ).toBe('response')
    expect(
      flowQuickAddContextForPort(
        ...portById('port:/minecraft:entity/events/go/sequence/0/trigger:trigger')
      )
    ).toBe('event')
    expect(
      flowQuickAddContextForPort(...portById('port:event:/minecraft:entity/events/go:add'))
    ).toBe('group')
    expect(
      flowQuickAddContextForPort(...portById('port:/minecraft:entity/events/go:input'))
    ).toBeNull()
  })
})
