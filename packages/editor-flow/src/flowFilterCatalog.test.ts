import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorModel } from '@salpland/protocol'
import { property } from '../test/property'
import { flowFilterCatalog } from './flowFilterCatalog'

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
})
