import type { FormJsonType, FormSchema } from './formSchema'

export function jsonValueType(value: unknown): FormJsonType | null {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  if (value && typeof value === 'object') return 'object'
  return null
}

/** Whether a value of type `actual` satisfies a schema type. */
function typeAccepts(type: FormJsonType, actual: FormJsonType | null): boolean {
  return actual === type || (type === 'number' && actual === 'integer')
}

const EMPTY_TYPES: FormJsonType[] = []
const OBJECT_TYPES: FormJsonType[] = ['object']
const ARRAY_TYPES: FormJsonType[] = ['array']

/** JSON types the schema accepts, falling back to the types of its known values. */
export function schemaValueTypes(schema: FormSchema): FormJsonType[] {
  if (schema.types.length) return schema.types
  if (schema.options.length) {
    const fromOptions = new Set<FormJsonType>()
    for (let index = 0; index < schema.options.length; index++) {
      const type = jsonValueType(schema.options[index]!.value)
      if (type) fromOptions.add(type === 'integer' ? 'number' : type)
    }
    if (fromOptions.size) return [...fromOptions]
  }
  if (schema.properties.length || schema.dynamic) return OBJECT_TYPES
  if (schema.items) return ARRAY_TYPES
  return EMPTY_TYPES
}

function clone<T>(value: T): T {
  return value && typeof value === 'object' ? (JSON.parse(JSON.stringify(value)) as T) : value
}

function emptyValueForType(
  type: FormJsonType | string | null | undefined,
  schema?: FormSchema
): unknown {
  if (type === 'object') {
    if (!schema) return {}
    return Object.fromEntries(
      schema.properties
        .filter(property => property.required)
        .map(property => [property.name, starterValue(property.schema)])
    )
  }
  if (type === 'array') {
    const minimum = schema?.constraints.min_items ?? 0
    const items: unknown[] = []
    while (items.length < minimum && schema?.items) items.push(starterValue(schema.items))
    return items
  }
  if (type === 'boolean') return false
  if (type === 'number' || type === 'integer') return clampNumber(0, schema)
  if (type === 'null') return null
  return ''
}

function clampNumber(value: number, schema?: FormSchema): number {
  const constraints = schema?.constraints
  if (!constraints) return value
  let result = value
  if (constraints.minimum !== undefined && result < constraints.minimum)
    result = constraints.minimum
  if (constraints.exclusive_minimum !== undefined && result <= constraints.exclusive_minimum) {
    result = constraints.exclusive_minimum + (constraints.multiple_of ?? 1)
  }
  if (constraints.maximum !== undefined && result > constraints.maximum)
    result = constraints.maximum
  return result
}

const VERSION = /^\d+(?:\.\d+)+$/

// Version pickers start at the newest version. Mixed options keep their schema order.
function firstOption(options: FormSchema['options']): unknown {
  const first = options[0]!.value
  let newest = first
  let parts: string[] = []
  for (const { value } of options) {
    if (typeof value !== 'string' || !VERSION.test(value)) return first
    const next = value.split('.')
    for (let index = 0; index < Math.max(next.length, parts.length); index++) {
      const difference = Number(next[index] ?? 0) - Number(parts[index] ?? 0)
      if (!difference) continue
      if (difference > 0) {
        newest = value
        parts = next
      }
      break
    }
  }
  return newest
}

/**
 * Whether `value` is a filled list of names or objects. Its items are picked one
 * by one; numbers in a list are the parts of one value, such as a color.
 */
function listsChoices(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some(item => typeof item === 'string' || jsonValueType(item) === 'object')
  )
}

/**
 * The value a newly enabled property starts with, in precedence order:
 * default, first snippet, first known value, then an empty value of its type.
 * A `null` default is skipped when the schema accepts non-null values, and a
 * list of names or objects starts empty.
 */
export function starterValue(
  schema: FormSchema | null,
  preferredType?: FormJsonType | null
): unknown {
  if (!schema) return emptyValueForType(preferredType)
  if (preferredType) {
    const matches = (value: unknown) =>
      typeAccepts(preferredType, jsonValueType(value)) && !listsChoices(value)
    if (matches(schema.default)) return clone(schema.default)
    for (const value of schema.snippets) if (matches(value)) return clone(value)
    for (const { value } of schema.options) if (matches(value)) return clone(value)
    return emptyValueForType(preferredType, schema)
  }
  const types = schemaValueTypes(schema)
  const hasNonNullType = types.some(type => type !== 'null')
  if (
    schema.default !== undefined &&
    !(schema.default === null && hasNonNullType) &&
    !listsChoices(schema.default)
  )
    return clone(schema.default)
  if (schema.snippets.length && !listsChoices(schema.snippets[0])) return clone(schema.snippets[0])
  if (schema.options.length) return clone(firstOption(schema.options))
  return emptyValueForType(types.find(type => type !== 'null') ?? types[0], schema)
}

/** Label for a property key: `minecraft:collision_box` → `Collision box`. */
export function humanizeKey(key: string): string {
  const start = key.lastIndexOf(':') + 1
  let words = ''
  let separated = true
  let previous = 0
  for (let index = start; index < key.length; index++) {
    const code = key.charCodeAt(index)
    if (code === 95 || code === 45 || code === 46) {
      // `_`, `-` and `.` runs collapse into one space.
      separated = true
      previous = 0
      continue
    }
    const upper = code >= 65 && code <= 90
    const lowerOrDigit = (previous >= 97 && previous <= 122) || (previous >= 48 && previous <= 57)
    if (separated) {
      if (words) words += ' '
      words += key[index]
    } else if (upper && lowerOrDigit) words += ` ${key[index]}`
    else words += key[index]
    separated = false
    previous = code
  }
  if (words.charCodeAt(0) <= 32 || words.charCodeAt(words.length - 1) <= 32) words = words.trim()
  if (!words) return key
  const first = words.charCodeAt(0)
  return first >= 97 && first <= 122
    ? String.fromCharCode(first - 32) + words.slice(1)
    : words.charAt(0).toUpperCase() + words.slice(1)
}
