import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorProperty } from '@salpland/protocol'
import { formSchemaFromEditorModel, formSchemaFromEditorProperty } from './formSchema'

function property(name: string, overrides: Partial<JsonEditorProperty> = {}): JsonEditorProperty {
  return {
    name,
    values: [],
    value_descriptions: {},
    value_options: [],
    types: [],
    default_snippets: [],
    deprecated: false,
    do_not_suggest: false,
    read_only: false,
    required: false,
    properties: [],
    items: null,
    ...overrides
  }
}

describe('language-server schemas', () => {
  it('normalizes catalog properties, constraints and nested members', () => {
    const health = property('minecraft:health', {
      types: ['object'],
      properties: [
        property('value', {
          types: ['integer'],
          required: true,
          constraints: { minimum: 1, maximum: 1024 },
          examples: [20]
        }),
        property('max', { types: ['integer'] })
      ]
    })
    const schema = formSchemaFromEditorProperty(health)
    expect(schema.types).toEqual(['object'])
    expect(schema.partial).toBe(false)
    expect(schema.properties.map(entry => [entry.name, entry.required])).toEqual([
      ['value', true],
      ['max', false]
    ])
    expect(schema.properties[0]!.schema.constraints).toEqual({ minimum: 1, maximum: 1024 })
    expect(schema.properties[0]!.schema.examples).toEqual([20])
  })

  it('keeps the shallow item schema the server sends for lists', () => {
    const command = formSchemaFromEditorProperty(
      property('command', {
        types: ['string', 'array'],
        items: property('[]', {
          types: ['string'],
          embedded_languages: [
            {
              language: 'mcfunction',
              starts_with: [],
              not_starts_with: [],
              leading_slash: 'forbidden'
            }
          ]
        })
      })
    )
    expect(command.items?.embeddedLanguages.map(rule => rule.language)).toEqual(['mcfunction'])
  })

  it('marks objects without resolved members as lazily loadable', () => {
    expect(
      formSchemaFromEditorProperty(property('components', { types: ['object'] })).partial
    ).toBe(true)
  })

  it('turns a model into an object schema with dynamic keys', () => {
    const schema = formSchemaFromEditorModel({
      fileType: 'entity',
      pointer: '/minecraft:entity/events',
      properties: [],
      allowsDynamicProperties: true,
      dynamicProperties: {
        key_patterns: ['^[a-z]+:'],
        key_pattern_required: true,
        property_name_patterns: [{ pattern: ':', message: 'Add a namespace.' }],
        property_name_values: ['minecraft:entity_spawned'],
        value_types: ['object'],
        values: [],
        default_snippets: []
      },
      valid: true,
      diagnostics: []
    })
    expect(schema.dynamic).toMatchObject({
      keyPatterns: ['^[a-z]+:'],
      keyPatternRequired: true,
      namePatterns: [{ pattern: ':', message: 'Add a namespace.' }],
      keySuggestions: ['minecraft:entity_spawned']
    })
    expect(schema.dynamic!.schema.types).toEqual(['object'])
  })
})
