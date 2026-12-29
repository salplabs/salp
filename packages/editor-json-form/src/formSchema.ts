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
  readonly name: string
  readonly required: boolean
  readonly schema: FormSchema
  /** What {@link titleOf} and {@link isSuggested} say, for those that build their schema late. */
  readonly title?: string | null
  readonly isSuggested?: boolean
}

/** The name of a member as people say it, if the schema has one. */
export const titleOf = (property: FormProperty): string | null | undefined =>
  property.title === undefined ? property.schema.title : property.title

/** Whether a member is worth offering to somebody who doesn't have it. */
export const isSuggested = (property: FormProperty): boolean =>
  property.isSuggested ?? (!property.schema.hidden && !property.schema.deprecated)

/**
 * A member that reads its schema when somebody looks at it. A group can have hundreds of possible
 * members, and a form shows only a few of them.
 */
class LazyProperty implements FormProperty {
  constructor(private readonly property: JsonEditorProperty) {}

  get name(): string {
    return this.property.name
  }

  get required(): boolean {
    return this.property.required
  }

  get title(): string | null {
    return this.property.title ?? null
  }

  get isSuggested(): boolean {
    return !this.property.do_not_suggest && !this.property.deprecated
  }

  get schema(): FormSchema {
    return formSchemaFromEditorProperty(this.property)
  }
}

const propertyLists = new WeakMap<readonly JsonEditorProperty[], FormProperty[]>()

function propertiesOf(list: readonly JsonEditorProperty[]): FormProperty[] {
  let properties = propertyLists.get(list)
  if (!properties)
    propertyLists.set(list, (properties = list.map(property => new LazyProperty(property))))
  return properties
}

const propertyNames = new WeakMap<readonly FormProperty[], Map<string, number>>()

/** The member of a schema with a name. */
export function propertyOf(schema: FormSchema | null, name: string): FormProperty | undefined {
  if (!schema) return undefined
  return schema.properties[propertyIndex(schema.properties, name)]
}

export function propertyIndex(properties: readonly FormProperty[], name: string): number {
  if (!properties.length) return -1
  let names = propertyNames.get(properties)
  if (!names) {
    names = new Map()
    for (let i = 0; i < properties.length; i++) names.set(properties[i]!.name, i)
    propertyNames.set(properties, names)
  }
  return names.get(name) ?? -1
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
    properties: propertiesOf(property.properties),
    dynamic: property.dynamic ? formDynamicFromEditor(property.dynamic) : null,
    items: property.items ? formSchemaFromEditorProperty(property.items) : null,
    embeddedLanguages: property.embedded_languages ?? [],
    reference: property.reference ?? null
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
      snippets: dynamic.default_snippets
    }),
    keyPatterns: dynamic.key_patterns,
    keyPatternRequired: dynamic.key_pattern_required,
    namePatterns: dynamic.property_name_patterns,
    keySuggestions: dynamic.property_name_values,
    title: dynamic.title ?? null,
    description: dynamic.description ?? null
  }
}

const modelSchemas = new WeakMap<object, FormSchema>()

/** What an editor model says about an object. Models with the same members share it. */
export function formSchemaFromEditorModel(model: JsonEditorModel): FormSchema {
  const { properties, dynamicProperties: dynamic } = model
  // Shapes without listed members can share one empty list, and only differ in this.
  const shape = dynamic ?? properties
  let schema = modelSchemas.get(shape)
  if (!schema) {
    schema = emptyFormSchema({
      types: ['object'],
      properties: propertiesOf(properties),
      dynamic: dynamic ? formDynamicFromEditor(dynamic) : null
    })
    modelSchemas.set(shape, schema)
  }
  return schema
}

const itemSchemas = new WeakMap<FormSchema, WeakMap<FormSchema, FormSchema>>()

/**
 * A list whose items have the members of one schema, and everything else of the one that the group
 * around the list has for them, such as choices for those that are texts.
 */
export function withItemMembers(list: FormSchema, members: FormSchema): FormSchema {
  const { items } = list
  if (!items) return members
  let known = itemSchemas.get(list)
  if (!known) itemSchemas.set(list, (known = new WeakMap()))
  let schema = known.get(members)
  if (!schema) {
    const { properties, dynamic } = members.items!
    known.set(members, (schema = { ...list, items: { ...items, properties, dynamic } }))
  }
  return schema
}

function stripUndefined(value: Record<string, unknown>) {
  for (const key of Object.keys(value))
    if (value[key] === undefined) Reflect.deleteProperty(value, key)
}
