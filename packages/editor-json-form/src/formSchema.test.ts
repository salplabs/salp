import { describe, expect, it } from 'vite-plus/test'
import type { JsonEditorProperty } from '@salplabs/protocol'
import { formSchemaFromEditorModel, formSchemaFromEditorProperty, propertyOf } from './formSchema'
import { starterValue } from './formValues'

function property(name: string, overrides: Partial<JsonEditorProperty> = {}): JsonEditorProperty {
  return {
    name,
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
    expect(schema.properties.map(entry => [entry.name, entry.required])).toEqual([
      ['value', true],
      ['max', false]
    ])
    expect(schema.properties[0]!.schema.constraints).toEqual({ minimum: 1, maximum: 1024 })
    expect(schema.properties[0]!.schema.examples).toEqual([20])
  })

  it('prefers the newest numeric version and preserves ties and mixed options', () => {
    const start = (...values: string[]) =>
      starterValue(
        formSchemaFromEditorProperty(
          property('version', {
            value_options: values.map(value => ({ value }))
          })
        )
      )
    expect(start('1.9', '1.10', '1.10.0', '1.2.3')).toBe('1.10')
    expect(start('1.10', '1.10.1')).toBe('1.10.1')
    expect(start('1.9', '1.10', 'latest')).toBe('1.9')
  })

  it('starts a list of names empty and keeps a list of numbers', () => {
    const start = (value: unknown) =>
      starterValue(
        formSchemaFromEditorProperty(property('list', { types: ['array'], default: value }))
      )
    expect(start(['campfire', 'fire'])).toEqual([])
    expect(start([{ test: 'is_family' }])).toEqual([])
    expect(start([255, 255, 255, 255])).toEqual([255, 255, 255, 255])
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

  it('reads the schema of a member only once, and only when somebody looks', () => {
    let reads = 0
    const component = property('components', { types: ['object'] })
    Object.defineProperty(component, 'types', { get: () => (reads++, ['object']) })
    const schema = formSchemaFromEditorModel({
      fileType: 'entity',
      pointer: '',
      properties: [component],
      allowsDynamicProperties: false,
      dynamicProperties: null,
      valid: true,
      diagnostics: []
    })
    expect(schema.properties[0]!.name).toBe('components')
    expect(reads).toBe(0)
    expect(propertyOf(schema, 'components')!.schema).toBe(schema.properties[0]!.schema)
    expect(reads).toBe(1)
    expect(propertyOf(schema, 'other')).toBeUndefined()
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
        value_literals: [],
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

  it('tells models apart that share one empty list of members', () => {
    const model = {
      fileType: 'entity',
      pointer: '',
      properties: [],
      allowsDynamicProperties: false,
      dynamicProperties: null,
      valid: true,
      diagnostics: []
    }
    const dynamicProperties = {
      key_patterns: ['.+'],
      key_pattern_required: false,
      property_name_patterns: [],
      property_name_values: [],
      value_types: ['string'],
      value_literals: [],
      default_snippets: []
    }
    const open = { ...model, allowsDynamicProperties: true, dynamicProperties }
    expect(formSchemaFromEditorModel(open).dynamic).not.toBeNull()
    expect(formSchemaFromEditorModel(model).dynamic).toBeNull()
  })
})
