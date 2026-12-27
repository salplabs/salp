import { describe, expect, it } from 'vitest'
import { formatSchema } from './knowledgeTools'

describe('bounded schema lookup', () => {
  it('shows incomplete projections and narrower-pointer guidance instead of claiming absence', () => {
    const result = formatSchema({
      path: 'BP/entities/demo.json',
      pointer: '/minecraft:entity/components',
      formatVersion: '1.21.0',
      depth: 2,
      parent: null,
      model: {
        fileType: 'entity',
        pointer: '/minecraft:entity/components',
        properties: [],
        allowsDynamicProperties: false,
        dynamicProperties: null,
        valid: true,
        diagnostics: [],
        truncated: true
      }
    })
    expect(result.ok).toBe(true)
    expect(result.output).toContain('incomplete')
    expect(result.output).toContain('narrower pointer')
    expect(result.output).not.toContain('Nothing is defined')
  })
})
