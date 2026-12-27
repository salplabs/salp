import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorModel } from '@salpland/protocol'
import { property } from '../test/property'
import { flowFilterCatalog } from './flowFilterCatalog'
import { buildFlowGraph } from './flowModel'

describe('filter test library', () => {
  const filterModel = {
    properties: [
      property('test', {
        types: ['string'],
        value_options: [
          { value: 'is_baby', description: null },
          { value: 'actor_health', description: null }
        ]
      }),
      property('any_of', { title: 'Any Of', types: ['array'] }),
      property('subject', { title: 'Subject', types: ['string'] })
    ],
    pointer: '/events/scratch/sequence/0/filters',
    fileType: 'entity',
    allowsDynamicProperties: false,
    dynamicProperties: null,
    valid: true,
    diagnostics: []
  } satisfies JsonEditorModel

  it('offers every test and logical group the language server reports', () => {
    expect(
      flowFilterCatalog(filterModel).map(entry => [entry.label, entry.description, entry.value])
    ).toEqual([
      ['Actor Health', 'actor_health', { test: 'actor_health' }],
      ['Any Of', 'any_of', { any_of: [] }],
      ['Is Baby', 'is_baby', { test: 'is_baby' }]
    ])
    expect(flowFilterCatalog(null)).toEqual([])
  })

  it('renders imported grouped tests as individual nodes with composition connections', () => {
    const graph = buildFlowGraph({
      events: {
        go: {
          filters: {
            all_of: [
              { test: 'is_baby', value: true },
              {
                any_of: [
                  { test: 'actor_health', value: 5 },
                  { test: 'is_family', value: 'cow' }
                ]
              }
            ]
          }
        }
      }
    })
    expect(graph.nodes.filter(node => node.kind === 'filter').map(node => node.label)).toEqual([
      'All Of',
      'Is Baby',
      'Any Of',
      'Actor Health',
      'Is Family'
    ])
    expect(graph.edges.filter(edge => edge.label === 'all_of')).toHaveLength(2)
    expect(graph.edges.filter(edge => edge.label === 'any_of')).toHaveLength(2)
  })

  it.each(['all_of', 'any_of', 'none_of'])(
    'limits %s members to membership connections in source and drafts',
    groupName => {
      const value = {
        [groupName]: [
          { test: 'is_baby', value: true },
          { any_of: [{ test: 'actor_health', value: 5 }] }
        ]
      }
      const graphs = [
        buildFlowGraph({ events: { go: { filters: value } } }),
        buildFlowGraph(
          {},
          { draftNodes: [{ id: 'group', name: 'filters', label: groupName, value }] }
        )
      ]
      for (const graph of graphs) {
        const filters = graph.nodes.filter(node => node.kind === 'filter')
        expect(
          filters[0]?.ports?.some(
            port => port.direction === 'output' && port.connectionType === 'event-trigger'
          )
        ).toBe(true)
        for (const member of filters.slice(1)) {
          expect(
            member.ports?.some(
              port => port.direction === 'output' && port.connectionType === 'event-trigger'
            )
          ).toBe(false)
          if (member.label === 'Any Of') {
            expect(member.ports?.filter(port => port.direction === 'output')).toMatchObject([
              { connectionType: 'response', multiplicity: 'many' }
            ])
          } else {
            expect(member.ports?.filter(port => port.direction === 'output')).toEqual([])
          }
        }
      }
    }
  )
})
