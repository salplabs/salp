import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorModel } from '@salplabs/protocol'
import { property } from '../test/property'
import { flowEventResponseCatalog } from './flowEventResponseCatalog'

describe('flow event response catalog', () => {
  it("lists the server's event responses and excludes automatic group changes", () => {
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

    expect(flowEventResponseCatalog(model).map(entry => entry.name)).toEqual([
      'queue_command',
      'sequence'
    ])
    expect(
      flowEventResponseCatalog(model).find(entry => entry.name === 'queue_command')?.value
    ).toEqual({ command: [] })
    expect(flowEventResponseCatalog(null)).toEqual([])
  })
})
