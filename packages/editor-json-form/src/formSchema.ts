import type {
  JsonEditorDynamicProperty,
  JsonEditorEmbeddedLanguage,
  JsonEditorModel,
  JsonEditorProperty,
  JsonEditorPropertyNamePattern,
  JsonEditorReference
} from '@salpland/protocol'

export type FormJsonType = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array'

export const FORM_JSON_TYPES: readonly FormJsonType[] = [
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'object',
  'array'
]

export type FormOption = {
  value: unknown
  /** Display text; the value is shown when omitted. */
  label?: string
  description?: string | null
}

/** JSON Schema validation keywords, camelCased as in the specification. */
export type FormConstraints = {
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
  exclusiveMaximum?: number
  multipleOf?: number
  minLength?: number
  maxLength?: number
  pattern?: string
  format?: string
  minItems?: number
  maxItems?: number
  uniqueItems?: boolean
  minProperties?: number
  maxProperties?: number
}

export type FormProperty = {
  name: string
  required: boolean
  schema: FormSchema
}

/** Keys an object accepts beyond its listed properties (`additionalProperties`, `patternProperties`). */
export type FormDynamicProperties = {
  schema: FormSchema
  keyPatterns: string[]
  /** Keys must match one of `keyPatterns`; otherwise these only select a schema. */
  keyPatternRequired: boolean
  /** Every key must match all of these (`propertyNames`), whatever `keyPatterns` allow. */
  namePatterns: JsonEditorPropertyNamePattern[]
  keySuggestions: string[]
  title?: string | null
  description?: string | null
}

/**
 * The editor's view of one schema location, taken from the language server's
 * editor model. Schema resolution (`$ref`, combinators, conditionals) and
 * validation happen once, in the Rust catalog; this is only what a form
 * needs to render controls and create values.
 */
export type FormSchema = {
  title?: string | null
  description?: string | null
  /** Accepted JSON types; empty means any value. */
  types: FormJsonType[]
  /** Enum/const values and other known values offered in a picker. */
  options: FormOption[]
  /** `options` are the only choices (set by hosts that lay out their own rows). */
  closed?: boolean
  default?: unknown
  snippets: unknown[]
  examples: unknown[]
  constraints: FormConstraints
  readOnly: boolean
  deprecated: boolean
  /** Hidden from "add property" suggestions (`doNotSuggest`). */
  hidden: boolean
  properties: FormProperty[]
  dynamic: FormDynamicProperties | null
  /** Schema for array items. */
  items: FormSchema | null
  embeddedLanguages: JsonEditorEmbeddedLanguage[]
  reference: JsonEditorReference | null
  /** Shaped from the current value because no schema describes it. */
  inferred: boolean
  /** Object members have not been resolved yet and may be loaded on demand. */
  partial: boolean
}

export function emptyFormSchema(overrides: Partial<FormSchema> = {}): FormSchema {
  return {
    types: [],
    options: [],
    snippets: [],
    examples: [],
    constraints: {},
    readOnly: false,
    deprecated: false,
    hidden: false,
    properties: [],
    dynamic: null,
    items: null,
    embeddedLanguages: [],
    reference: null,
    inferred: false,
    partial: false,
    ...overrides
  }
}

function isFormJsonType(value: string): value is FormJsonType {
  return (FORM_JSON_TYPES as readonly string[]).includes(value)
}

const propertyCache = new WeakMap<JsonEditorProperty, FormSchema>()

/**
 * Normalize a catalog property from the language server. Results are cached
 * per (immutable) property object so repeated row builds share schemas.
 */
export function formSchemaFromEditorProperty(property: JsonEditorProperty): FormSchema {
  const cached = propertyCache.get(property)
  if (cached) return cached
  const types = property.types.filter(isFormJsonType)
  if (property.properties.length && !types.includes('object')) types.push('object')
  if (property.items && !types.includes('array')) types.push('array')
  const options: FormOption[] = property.value_options.length
    ? property.value_options.map(option => ({
        value: option.value,
        description: option.description ?? null
      }))
    : property.values.map(value => ({
        value,
        description: property.value_descriptions[value] ?? null
      }))
  const constraints = property.constraints ?? {}
  const schema = emptyFormSchema({
    title: property.title ?? null,
    description: property.description || property.markdown_description || null,
    types,
    options,
    default: property.default,
    snippets: property.default_snippets,
    examples: property.examples ?? [],
    constraints: {
      minimum: constraints.minimum,
      maximum: constraints.maximum,
      exclusiveMinimum: constraints.exclusive_minimum,
      exclusiveMaximum: constraints.exclusive_maximum,
      multipleOf: constraints.multiple_of,
      minLength: constraints.min_length,
      maxLength: constraints.max_length,
      pattern: constraints.pattern,
      format: constraints.format,
      minItems: constraints.min_items,
      maxItems: constraints.max_items,
      uniqueItems: constraints.unique_items,
      minProperties: constraints.min_properties,
      maxProperties: constraints.max_properties
    },
    readOnly: property.read_only,
    deprecated: property.deprecated,
    hidden: property.do_not_suggest,
    properties: property.properties.map(child => ({
      name: child.name,
      required: child.required,
      schema: formSchemaFromEditorProperty(child)
    })),
    dynamic: property.dynamic ? formDynamicFromEditor(property.dynamic) : null,
    items: property.items ? formSchemaFromEditorProperty(property.items) : null,
    embeddedLanguages: property.embedded_languages ?? [],
    reference: property.reference ?? null,
    // Non-recursive models strip nested members; load them when expanded.
    partial: types.includes('object') && !property.properties.length
  })
  stripUndefined(schema.constraints)
  propertyCache.set(property, schema)
  return schema
}

function formDynamicFromEditor(dynamic: JsonEditorDynamicProperty): FormDynamicProperties {
  const types = dynamic.value_types.filter(isFormJsonType)
  const literals = dynamic.value_literals ?? []
  return {
    schema: emptyFormSchema({
      title: dynamic.title ?? null,
      description: dynamic.description ?? null,
      types,
      options: literals.length
        ? literals.map(value => ({ value }))
        : dynamic.values.map(value => ({ value })),
      default: dynamic.default,
      snippets: dynamic.default_snippets,
      partial: types.includes('object') || !types.length
    }),
    keyPatterns: dynamic.key_patterns,
    keyPatternRequired: dynamic.key_pattern_required,
    namePatterns: dynamic.property_name_patterns,
    keySuggestions: dynamic.property_name_values,
    title: dynamic.title ?? null,
    description: dynamic.description ?? null
  }
}

/** The object schema an editor model describes at its pointer. */
export function formSchemaFromEditorModel(
  model: JsonEditorModel,
  overrides: Partial<FormSchema> = {}
): FormSchema {
  return emptyFormSchema({
    types: ['object'],
    properties: model.properties.map(property => ({
      name: property.name,
      required: property.required,
      schema: formSchemaFromEditorProperty(property)
    })),
    dynamic: model.dynamicProperties ? formDynamicFromEditor(model.dynamicProperties) : null,
    ...overrides
  })
}

function stripUndefined(value: Record<string, unknown>) {
  for (const key of Object.keys(value))
    if (value[key] === undefined) Reflect.deleteProperty(value, key)
}
