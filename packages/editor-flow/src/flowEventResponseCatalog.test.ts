import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorModel } from '@salplabs/protocol'
import { property } from '../test/property'
import { flowEventResponseCatalog } from './flowEventResponseCatalog'

describe('flow event response catalog', () => {
  it("lists the server's event responses with a value to start with", () => {
    const model = {
      properties: [
        property('remove', { title: 'Remove' }),
        property('queue_command', {
          title: 'Queue Command',
          properties: [property('command', { types: ['array'], required: true })]
        }),
        property('sequence', { title: 'Sequence', types: ['array'] })
      ],
      pointer: '/events/scratch',
      fileType: 'entity',
      allowsDynamicProperties: true,
      dynamicProperties: null,
      valid: true,
      diagnostics: []
    } satisfies JsonEditorModel

    expect(flowEventResponseCatalog(model)).toMatchObject([
      { name: 'remove', label: 'Remove component groups', value: { component_groups: [] } },
      { name: 'queue_command', value: { command: [] } },
      { name: 'sequence', value: [] }
    ])
    expect(flowEventResponseCatalog(null)).toEqual([])
  })
})
