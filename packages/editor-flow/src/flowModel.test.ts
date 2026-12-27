import { describe, expect, it } from 'vite-plus/test'
import { buildFlowGraph } from './flowModel'

describe('buildFlowGraph', () => {
  it('indexes root components, named groups, permutations, and event references', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        components: {
          'minecraft:health': { value: 20 },
          'minecraft:unknown_component': { enabled: true }
        },
        component_groups: {
          'demo:adult': { 'minecraft:movement': { value: 0.2 } },
          'demo:angry': { 'minecraft:damage_sensor': { triggers: [] } }
        },
        permutations: [
          { condition: 'q.is_baby', components: { 'minecraft:scale': { value: 0.5 } } }
        ],
        events: {
          'demo:grow': {
            filters: { all_of: [{ test: 'q.is_baby', subject: 'self', value: false }] },
            sequence: [
              { add: { component_groups: ['demo:adult'] } },
              { remove: ['demo:angry'] },
              { randomize: [{ trigger: 'demo:angry' }, { queue_command: { command: ['say hi'] } }] }
            ]
          }
        }
      }
    })

    expect(graph.errors).toEqual([])
    expect(graph.groups.map(group => group.label)).toEqual([
      'Root components',
      'Components',
      'Group · demo:adult',
      'Group · demo:angry',
      'Permutation 1 components'
    ])
    expect(
      graph.nodes.find(
        node => node.pointer === '/minecraft:entity/components/minecraft:unknown_component'
      )?.kind
    ).toBe('component')
    expect(
      graph.nodes.find(node => node.pointer === '/minecraft:entity/events/demo:grow/filters')?.kind
    ).toBe('filter')
    expect(
      graph.nodes.find(node => node.pointer === '/minecraft:entity/events/demo:grow/sequence')?.kind
    ).toBe('sequence')
    expect(
      graph.nodes.find(
        node => node.pointer === '/minecraft:entity/events/demo:grow/sequence/2/randomize'
      )?.kind
    ).toBe('randomize')
    expect(
      graph.nodes.find(
        node =>
          node.pointer === '/minecraft:entity/events/demo:grow/sequence/2/randomize/1/queue_command'
      )?.kind
    ).toBe('response')
    expect(
      graph.nodes.find(node => node.pointer === '/minecraft:entity/events/demo:grow/sequence/0/add')
    ).toBeUndefined()
    const sequence = graph.nodes.find(
      node => node.pointer === '/minecraft:entity/events/demo:grow/sequence'
    )!
    const randomize = graph.nodes.find(
      node => node.pointer === '/minecraft:entity/events/demo:grow/sequence/2/randomize'
    )!
    expect(sequence.ports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectionType: 'response', direction: 'input' }),
        expect.objectContaining({ connectionType: 'response', direction: 'output' })
      ])
    )
    expect(randomize.ports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectionType: 'response', direction: 'input' }),
        expect.objectContaining({ connectionType: 'response', direction: 'output' })
      ])
    )
    expect(sequence.ports?.filter(port => port.operation === 'add')).toHaveLength(1)
    expect(sequence.ports?.filter(port => port.operation === 'remove')).toHaveLength(1)
    expect(
      graph.edges.some(
        edge => edge.kind === 'reference' && edge.label === 'add' && edge.to.includes('demo:adult')
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        edge =>
          edge.kind === 'reference' && edge.label === 'remove' && edge.to.includes('demo:angry')
      )
    ).toBe(true)
    expect(
      new Set(graph.edges.filter(edge => edge.label === 'add').map(edge => edge.fromPort)).size
    ).toBe(1)
    expect(graph.edges.find(edge => edge.label === 'add')?.sourcePointer).toContain('/add')
    const filter = graph.nodes.find(
      node => node.pointer === '/minecraft:entity/events/demo:grow/filters'
    )!
    expect(filter.ports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectionType: 'event-trigger', direction: 'input' }),
        expect.objectContaining({ connectionType: 'event-trigger', direction: 'output' })
      ])
    )
    expect(
      graph.edges.some(
        edge =>
          edge.kind === 'reference' &&
          edge.from === filter.id &&
          edge.connectionType === 'filter-flow'
      )
    ).toBe(true)
  })

  it('automatically groups root components by navigation, behavior, and normal categories', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        components: {
          'minecraft:health': { value: 20 },
          'minecraft:navigation.walk': {},
          'minecraft:behavior.random_stroll': { priority: 6 }
        }
      }
    })
    const root = graph.groups[0]!
    const navigation = graph.groups.find(group => group.label === 'Navigation components')!
    const behavior = graph.groups.find(group => group.label === 'Behavior components')!
    const normal = graph.groups.find(group => group.label === 'Components')!

    expect([navigation, behavior, normal].every(group => group.visualOnly)).toBe(true)
    expect([navigation, behavior, normal].every(group => group.parentGroupId === root.id)).toBe(
      true
    )
    expect(navigation.nodeIds.map(id => graph.nodes.find(node => node.id === id)?.summary)).toEqual(
      ['minecraft:navigation.walk']
    )
    expect(behavior.nodeIds.map(id => graph.nodes.find(node => node.id === id)?.summary)).toEqual([
      'minecraft:behavior.random_stroll'
    ])
    expect(normal.nodeIds.map(id => graph.nodes.find(node => node.id === id)?.summary)).toEqual([
      'minecraft:health'
    ])
    expect(new Set([...navigation.nodeIds, ...behavior.nodeIds, ...normal.nodeIds])).toEqual(
      new Set(root.nodeIds)
    )
    expect(
      graph.nodes.filter(node => node.kind === 'component').every(node => node.groupId === root.id)
    ).toBe(true)
  })

  it('keeps standard and custom event responses discoverable as response nodes', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        events: {
          'demo:custom': {
            set_property: { value: 'x' },
            'demo:animation': { animation: 'wave' },
            filters: { test: 'is_family', subject: 'self', value: 'player' }
          }
        }
      }
    })

    expect(graph.nodes.find(node => node.summary === 'set_property')?.kind).toBe('response')
    expect(graph.nodes.find(node => node.summary === 'demo:animation')?.kind).toBe('response')
    expect(graph.nodes.find(node => node.summary === 'filters')?.kind).toBe('filter')
  })

  it('attaches loaded responses through parent response hubs and response inputs', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        events: {
          'demo:go': {
            queue_command: { command: ['say hi'] },
            sequence: [{ trigger: { event: 'demo:done' } }]
          }
        }
      }
    })
    const event = graph.nodes.find(node => node.kind === 'event' && node.summary === 'demo:go')!
    const response = graph.nodes.find(
      node => node.kind === 'response' && node.summary === 'queue_command'
    )!
    const hub = event.ports?.find(port => port.connectionType === 'response')
    const input = response.ports?.find(port => port.connectionType === 'response')
    const edge = graph.edges.find(
      candidate => candidate.to === response.id && candidate.connectionType === 'response'
    )!
    if (!hub || !input) throw new Error('Expected response connectors')
    expect(hub.direction).toBe('output')
    expect(input.direction).toBe('input')
    expect(edge.from).toBe(event.id)
    expect(edge.fromPort).toBe(hub.id)
    expect(edge.toPort).toBe(input.id)
    expect(edge.sourcePointer).toBe(response.pointer)
  })

  it('labels components as words without any namespace', () => {
    const graph = buildFlowGraph({
      components: { 'minecraft:behavior.melee_attack': {}, 'demo:glow_trail': {} }
    })
    expect(graph.nodes.filter(node => node.kind === 'component').map(node => node.label)).toEqual(
      expect.arrayContaining(['Behavior Melee Attack', 'Glow Trail'])
    )
  })

  it('accepts a direct entity object and reports invalid input', () => {
    const direct = buildFlowGraph({ components: { 'minecraft:physics': {} } })
    expect(direct.rootPointer).toBe('')
    expect(direct.nodes.some(node => node.summary === 'minecraft:physics')).toBe(true)
    expect(buildFlowGraph(null).errors).toEqual(['Entity document must contain an object.'])
  })

  it('exposes schema-discovered component response ports and event edges', () => {
    const graph = buildFlowGraph(
      {
        'minecraft:entity': {
          components: { 'minecraft:ageable': { grow_up: { event: 'demo:grow' } } },
          events: { 'demo:grow': {} }
        }
      },
      {
        componentEventPorts: new Map([
          [
            '/minecraft:entity/components/minecraft:ageable',
            [
              {
                pointer: '/minecraft:entity/components/minecraft:ageable/grow_up',
                label: 'Event: Grow Up',
                kind: 'event-response'
              }
            ]
          ]
        ])
      }
    )
    const component = graph.nodes.find(node => node.kind === 'component')!
    const event = graph.nodes.find(node => node.kind === 'event')!
    expect(component.ports).toHaveLength(1)
    expect(component.ports![0]!.direction).toBe('output')
    const eventInput = event.ports!.find(port => port.direction === 'input')!
    expect(eventInput.kind).toBe('trigger')
    expect(
      graph.nodes.some(
        node => node.parentId === event.id && (node.summary === 'add' || node.summary === 'remove')
      )
    ).toBe(false)
    const addPorts = event.ports?.filter(port => port.operation === 'add') ?? []
    const removePorts = event.ports?.filter(port => port.operation === 'remove') ?? []
    expect(addPorts).toHaveLength(1)
    expect(removePorts).toHaveLength(1)
    expect(addPorts[0]?.multiplicity).toBe('many')
    expect(
      graph.edges.some(
        edge =>
          edge.kind === 'event' &&
          edge.fromPort === component.ports![0]!.id &&
          edge.toPort === eventInput.id
      )
    ).toBe(true)
  })

  it('keeps one event-entry port multi-connectable for multiple sources', () => {
    const graph = buildFlowGraph(
      {
        'minecraft:entity': {
          components: {
            'minecraft:ageable': { grow_up: { event: 'demo:grow' } },
            'minecraft:timer': { time_down_event: { event: 'demo:grow' } }
          },
          events: { 'demo:grow': {} }
        }
      },
      {
        componentEventPorts: new Map([
          [
            '/minecraft:entity/components/minecraft:ageable',
            [
              {
                pointer: '/minecraft:entity/components/minecraft:ageable/grow_up',
                label: 'Grow up',
                kind: 'event-response'
              }
            ]
          ],
          [
            '/minecraft:entity/components/minecraft:timer',
            [
              {
                pointer: '/minecraft:entity/components/minecraft:timer/time_down_event',
                label: 'Timer end',
                kind: 'event-response'
              }
            ]
          ]
        ])
      }
    )
    const event = graph.nodes.find(node => node.kind === 'event')!
    const entry = event.ports!.find(port => port.label === 'Event entry')!
    const incoming = graph.edges.filter(
      edge => edge.kind === 'event' && edge.to === event.id && edge.toPort === entry.id
    )

    expect(entry.multiplicity).toBe('many')
    expect(incoming).toHaveLength(2)
  })

  it('gives trigger responses their own output port and event edge', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        events: { 'demo:grow': { trigger: { event: 'demo:grow' } } }
      }
    })
    const trigger = graph.nodes.find(node => node.summary === 'trigger')!
    const event = graph.nodes.find(node => node.kind === 'event')!
    expect(event.label).toBe('Event')
    expect(event.summary).toBe('demo:grow')
    expect(trigger.ports?.find(port => port.kind === 'trigger')?.direction).toBe('output')
    expect(trigger.ports?.find(port => port.kind === 'response')?.direction).toBe('input')
    expect(
      graph.edges.some(
        edge =>
          edge.kind === 'event' &&
          edge.fromPort === trigger.ports![0]!.id &&
          edge.toPort === event.ports![0]!.id
      )
    ).toBe(true)
  })

  it('keeps a component event connection visible when its event adds a group', () => {
    const graph = buildFlowGraph(
      {
        'minecraft:entity': {
          components: { 'minecraft:ageable': { grow_up: { event: 'demo:grow' } } },
          component_groups: { 'demo:adult': {} },
          events: { 'demo:grow': { add: { component_groups: ['demo:adult'] } } }
        }
      },
      {
        componentEventPorts: new Map([
          [
            '/minecraft:entity/components/minecraft:ageable',
            [
              {
                pointer: '/minecraft:entity/components/minecraft:ageable/grow_up',
                label: 'Event: Grow Up',
                kind: 'event-response'
              }
            ]
          ]
        ])
      }
    )
    const component = graph.nodes.find(node => node.kind === 'component')!
    const event = graph.nodes.find(node => node.kind === 'event')!
    const group = graph.groups.find(candidate => candidate.label === 'Group · demo:adult')!
    expect(
      graph.edges.some(
        edge => edge.kind === 'event' && edge.from === component.id && edge.to === event.id
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        edge => edge.kind === 'reference' && edge.label === 'add' && edge.to === group.id
      )
    ).toBe(true)
    expect(event.ports?.filter(port => port.operation === 'add')).toHaveLength(1)
  })

  it('creates an unattached response draft with a left response input connector', () => {
    const graph = buildFlowGraph(
      { 'minecraft:entity': { events: { 'demo:ready': {} } } },
      {
        draftNodes: [
          { id: 'draft-1', name: 'queue_command', label: 'Queue Command', value: { command: [''] } }
        ]
      }
    )
    const draft = graph.nodes.find(node => node.pointer === 'draft:draft-1')!
    expect(draft.kind).toBe('response')
    expect(draft.ports).toEqual([
      expect.objectContaining({
        connectionType: 'response',
        multiplicity: 'one',
        direction: 'input'
      })
    ])
    expect(graph.edges.some(edge => edge.from === draft.id)).toBe(false)
    expect(graph.nodes.find(node => node.kind === 'event')?.ports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connectionType: 'response',
          direction: 'output',
          multiplicity: 'many'
        })
      ])
    )
  })

  it('shares one multi-connect operation port across sequence group references', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        component_groups: { 'demo:a': {}, 'demo:b': {} },
        events: {
          'demo:go': {
            sequence: [
              { add: { component_groups: ['demo:a'] } },
              { add: { component_groups: ['demo:b'] } }
            ]
          }
        }
      }
    })
    const sequence = graph.nodes.find(node => node.summary === 'sequence')!
    const edges = graph.edges.filter(edge => edge.from === sequence.id && edge.label === 'add')
    expect(sequence.ports?.filter(port => port.operation === 'add')).toHaveLength(1)
    expect(edges).toHaveLength(2)
    expect(new Set(edges.map(edge => edge.fromPort)).size).toBe(1)
    expect(new Set(edges.map(edge => edge.sourcePointer)).size).toBe(2)
  })
})

describe('randomize branch data', () => {
  it('shares a weight across group and response edges without turning payloads into nodes', () => {
    const graph = buildFlowGraph({
      component_groups: { adult: {} },
      events: {
        grow: {
          randomize: [
            {
              weight: 3,
              add: { component_groups: ['adult'] },
              queue_command: { command: ['say hi'] }
            },
            { trigger: 'grow' }
          ]
        }
      }
    })
    const branches = graph.edges.filter(edge => edge.dataPointer)
    expect(branches).toHaveLength(3)
    expect(
      branches
        .filter(edge => edge.dataPointer === '/events/grow/randomize/0')
        .map(edge => edge.data)
    ).toEqual([{ weight: 3 }, { weight: 3 }])
    expect(
      branches.find(edge => edge.dataPointer === '/events/grow/randomize/1')?.data?.weight
    ).toBeUndefined()
    expect(graph.nodes.some(node => node.summary === 'weight' || node.summary === 'command')).toBe(
      false
    )
    const hub = graph.nodes.find(node => node.kind === 'randomize')!
    expect(
      hub.ports
        ?.filter(port => port.direction === 'output' && port.kind !== 'filter')
        .every(port => port.multiplicity === 'many')
    ).toBe(true)
  })
})

describe('filter graph nodes', () => {
  it('shows component filters, nested event filters, and grouped logic as editable nodes', () => {
    const graph = buildFlowGraph({
      components: {
        'minecraft:damage_sensor': {
          triggers: [
            {
              on_damage: {
                event: 'hit',
                filters: { all_of: [{ test: 'is_family', value: 'player' }] }
              }
            }
          ]
        },
        'minecraft:breedable': { love_filters: { test: 'is_family', value: 'cow' } }
      },
      events: {
        hit: {
          filters: { test: 'is_family', value: 'player' },
          sequence: [
            {
              filters: { any_of: [{ test: 'is_baby', value: true }] },
              add: { component_groups: ['adult'] }
            }
          ]
        }
      },
      component_groups: { adult: {} }
    })
    const filters = graph.nodes.filter(node => node.kind === 'filter')
    expect(filters).toHaveLength(6)
    expect(filters.every(node => node.ports?.some(port => port.direction === 'input'))).toBe(true)
    expect(graph.nodes.some(node => node.summary === 'all_of' || node.summary === 'test')).toBe(
      false
    )
    const condition = graph.edges.find(
      edge => edge.sourcePointer === '/events/hit/sequence/0/filters'
    )!
    expect(condition.connectionType).toBe('filter-flow')
    expect(graph.nodes.find(node => node.id === condition.to)?.flowScopePointer).toBe(
      '/events/hit/sequence/0'
    )
  })

  it('exposes empty schema-backed filter fields and creates semantic filter drafts', () => {
    const graph = buildFlowGraph(
      { components: { sensor: { on_damage: { event: 'hit' } } } },
      {
        componentEventPorts: new Map([
          [
            '/components/sensor',
            [{ pointer: '/components/sensor/on_damage/filters', label: 'Filters', kind: 'filter' }]
          ]
        ]),
        draftNodes: [
          {
            id: 'condition',
            name: 'filters',
            label: 'Filters',
            value: { test: 'is_baby', value: true }
          }
        ]
      }
    )
    expect(graph.nodes.find(node => node.kind === 'component')?.ports).toContainEqual(
      expect.objectContaining({ kind: 'filter', connectionType: 'response', multiplicity: 'one' })
    )
    expect(graph.nodes.find(node => node.pointer === 'draft:condition')).toMatchObject({
      kind: 'filter',
      id: 'response:draft:condition'
    })
  })
})

describe('inline event filter paths', () => {
  it('routes each component event through its own condition and target definition', () => {
    const graph = buildFlowGraph({
      components: {
        sensor: {
          on_damage: { event: 'hit', filters: { test: 'is_baby', value: true } },
          on_tick: { event: 'tick', filters: { test: 'actor_health', value: 5 } }
        }
      },
      events: { hit: {}, tick: {} }
    })
    const component = graph.nodes.find(node => node.kind === 'component')!
    for (const [name, event] of [
      ['on_damage', 'hit'],
      ['on_tick', 'tick']
    ]) {
      const gate = graph.nodes.find(node => node.pointer === `/components/sensor/${name}/filters`)!
      const target = graph.nodes.find(node => node.pointer === `/events/${event}`)!
      expect(
        graph.edges.find(edge => edge.from === component.id && edge.to === gate.id)
      ).toMatchObject({ connectionType: 'filter-flow', filterPointer: gate.pointer })
      expect(
        graph.edges.find(edge => edge.from === gate.id && edge.to === target.id)
      ).toMatchObject({ connectionType: 'event-trigger' })
      expect(graph.edges.some(edge => edge.from === component.id && edge.to === target.id)).toBe(
        false
      )
      expect(
        gate.ports
          ?.filter(port => port.connectionType === 'event-trigger')
          .map(port => port.direction)
      ).toEqual(['input', 'output'])
    }
  })

  it('routes incoming triggers through the event definition condition before its entry', () => {
    const graph = buildFlowGraph(
      {
        components: { sensor: { on_damage: { event: 'hit' } } },
        events: {
          hit: {
            filters: { test: 'is_family', value: 'player' },
            queue_command: { command: ['say hi'] }
          }
        }
      },
      {
        componentEventPorts: new Map([
          [
            '/components/sensor',
            [{ pointer: '/components/sensor/on_damage', label: 'Damage', kind: 'event-response' }]
          ]
        ])
      }
    )
    const component = graph.nodes.find(node => node.kind === 'component')!
    const event = graph.nodes.find(node => node.kind === 'event')!
    const gate = graph.nodes.find(node => node.pointer === '/events/hit/filters')!
    expect(
      graph.edges.some(
        edge => edge.from === component.id && edge.to === gate.id && edge.kind === 'event'
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        edge =>
          edge.from === gate.id && edge.to === event.id && edge.connectionType === 'filter-flow'
      )
    ).toBe(true)
    expect(graph.edges.some(edge => edge.from === event.id && edge.to === gate.id)).toBe(false)
    expect(gate.ports?.find(port => port.direction === 'input')).toMatchObject({
      multiplicity: 'many',
      ownerPointer: event.pointer
    })
  })

  it('gates every action in a weighted branch and preserves the original condition scope', () => {
    const graph = buildFlowGraph({
      component_groups: { adult: {} },
      events: {
        go: {
          randomize: [
            {
              weight: 3,
              filters: { test: 'is_baby', value: true },
              trigger: 'done',
              queue_command: { command: ['say hi'] },
              add: { component_groups: ['adult'] }
            }
          ]
        },
        done: {}
      }
    })
    const gate = graph.nodes.find(node => node.pointer === '/events/go/randomize/0/filters')!
    const randomize = graph.nodes.find(node => node.kind === 'randomize')!
    const trigger = graph.nodes.find(node => node.pointer === '/events/go/randomize/0/trigger')!
    const command = graph.nodes.find(
      node => node.pointer === '/events/go/randomize/0/queue_command'
    )!
    expect(gate.flowScopePointer).toBe('/events/go/randomize/0')
    expect(
      graph.edges.find(edge => edge.from === randomize.id && edge.to === gate.id)
    ).toMatchObject({ connectionType: 'filter-flow', data: { weight: 3 } })
    expect([trigger.parentId, command.parentId]).toEqual([gate.id, gate.id])
    expect(graph.edges.filter(edge => edge.from === gate.id).map(edge => edge.label)).toEqual(
      expect.arrayContaining(['trigger', 'queue_command', 'add'])
    )
    expect(graph.edges.some(edge => edge.from === randomize.id && edge.to === trigger.id)).toBe(
      false
    )
  })
})
