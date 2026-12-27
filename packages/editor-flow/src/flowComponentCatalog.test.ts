import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorModel, JsonEditorProperty } from '@salpland/protocol'
import { property as catalogProperty } from '../test/property'
import { flowComponentCatalog } from './flowComponentCatalog'

function property(name: string, properties: JsonEditorProperty[] = []): JsonEditorProperty {
  return catalogProperty(name, {
    properties,
    description: null,
    markdown_description: null,
    dynamic: null
  })
}

function model(properties: JsonEditorProperty[]): JsonEditorModel {
  return {
    fileType: 'entity',
    pointer: '',
    properties,
    allowsDynamicProperties: false,
    dynamicProperties: null,
    valid: true,
    diagnostics: []
  }
}

describe('Flow component catalog', () => {
  it('uses direct component properties when the LSP flattens them', () => {
    const catalog = flowComponentCatalog(model([property('minecraft:health')]), null)
    expect(catalog.names).toEqual(['minecraft:health'])
    expect(catalog.properties[0]?.name).toBe('minecraft:health')
  })

  it('recovers nested components from the recursive entity model', () => {
    const catalog = flowComponentCatalog(
      model([]),
      model([
        property('minecraft:entity', [
          property('description'),
          property('components', [property('minecraft:physics')])
        ])
      ])
    )
    expect(catalog.names).toEqual(['minecraft:physics'])
    expect(catalog.properties[0]?.name).toBe('minecraft:physics')
  })
})
