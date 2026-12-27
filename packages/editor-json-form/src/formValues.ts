import { emptyFormSchema, FORM_JSON_TYPES, type FormJsonType, type FormSchema } from './formSchema'

export function jsonValueType(value: unknown): FormJsonType | null {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  if (value && typeof value === 'object') return 'object'
  return null
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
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

/**
 * The type the editor presents: the current value's type when the schema
 * accepts it, otherwise the type of the value the schema would start with.
 */
export function resolveFormType(schema: FormSchema, value?: unknown): FormJsonType | null {
  const types = schemaValueTypes(schema)
  const current = jsonValueType(value)
  if (current) {
    let accepted = types.length === 0
    if (!accepted) {
      for (let index = 0; index < types.length; index++) {
        if (typeAccepts(types[index]!, current)) {
          accepted = true
          break
        }
      }
    }
    if (accepted) {
      // Report integers as numbers unless the schema is integer-only.
      return current === 'integer' && types.includes('number') && !types.includes('integer')
        ? 'number'
        : current
    }
    if (value !== undefined) return current
  }
  const starterType = jsonValueType(starterValue(schema))
  if (starterType && (!types.length || types.some(type => typeAccepts(type, starterType)))) {
    return starterType === 'integer' && !types.includes('integer') ? 'number' : starterType
  }
  return types.find(type => FORM_JSON_TYPES.includes(type)) ?? null
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

export function emptyValueForType(
  type: FormJsonType | string | null | undefined,
  schema?: FormSchema
): unknown {
  if (type === 'object') {
    return Object.fromEntries(
      (schema?.properties ?? [])
        .filter(property => property.required)
        .map(property => [property.name, starterValue(property.schema)])
    )
  }
  if (type === 'array') {
    const minimum = schema?.constraints.minItems ?? 0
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
  if (constraints.exclusiveMinimum !== undefined && result <= constraints.exclusiveMinimum) {
    result = constraints.exclusiveMinimum + (constraints.multipleOf ?? 1)
  }
  if (constraints.maximum !== undefined && result > constraints.maximum)
    result = constraints.maximum
  return result
}

const VERSION = /^\d+(?:\.\d+)+$/

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

/**
 * For version pickers (`format_version`, `min_engine_version`, …) a new value
 * should be the newest version, not the first (usually oldest) one listed.
 */
function newestVersion(values: readonly unknown[]): string | undefined {
  if (values.length < 2 || !values.every(value => typeof value === 'string' && VERSION.test(value)))
    return undefined
  return (values as string[]).reduce((newest, value) =>
    compareVersions(value, newest) > 0 ? value : newest
  )
}

/**
 * The value a newly enabled property starts with, in precedence order:
 * default, first snippet, first known value, then an empty value of its type.
 * A `null` default is skipped when the schema accepts non-null values.
 */
export function starterValue(schema: FormSchema, preferredType?: FormJsonType | null): unknown {
  if (preferredType) {
    const typed = [
      schema.default,
      ...schema.snippets,
      ...schema.options.map(option => option.value)
    ].find(
      candidate => candidate !== undefined && typeAccepts(preferredType, jsonValueType(candidate))
    )
    return typed !== undefined ? clone(typed) : emptyValueForType(preferredType, schema)
  }
  const types = schemaValueTypes(schema)
  const hasNonNullType = types.some(type => type !== 'null')
  if (schema.default !== undefined && !(schema.default === null && hasNonNullType))
    return clone(schema.default)
  if (schema.snippets.length) return clone(schema.snippets[0])
  if (schema.options.length)
    return clone(
      newestVersion(schema.options.map(option => option.value)) ?? schema.options[0]!.value
    )
  const type =
    schema.types.find(entry => entry !== 'null') ??
    schema.types[0] ??
    (schema.properties.length || schema.dynamic ? 'object' : schema.items ? 'array' : null)
  return emptyValueForType(type, schema)
}

const inferredSchemas = new Map<string, FormSchema>()

/**
 * A schema describing an existing value, for documents (or parts) no schema
 * covers. It is shallow and shared per JSON type: rows list an object's
 * present keys as free-form entries, and array items are shaped one by one.
 */
export function inferFormSchema(value: unknown): FormSchema {
  const raw = jsonValueType(value)
  const type = raw === 'integer' ? 'number' : raw
  const key = type ?? 'any'
  let schema = inferredSchemas.get(key)
  if (!schema) {
    schema = emptyFormSchema({
      types: type ? [type] : [],
      inferred: true,
      dynamic:
        type === 'object'
          ? {
              schema: emptyFormSchema({ inferred: true }),
              keyPatterns: [],
              namePatterns: [],
              keyPatternRequired: false,
              keySuggestions: []
            }
          : null
    })
    inferredSchemas.set(key, schema)
  }
  return schema
}

export function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
    return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (Array.isArray(left)) {
    const other = right as unknown[]
    return (
      left.length === other.length && left.every((item, index) => jsonEqual(item, other[index]))
    )
  }
  const leftKeys = Object.keys(left)
  const rightRecord = right as Record<string, unknown>
  if (leftKeys.length !== Object.keys(rightRecord).length) return false
  return leftKeys.every(
    key =>
      Object.prototype.hasOwnProperty.call(rightRecord, key) &&
      jsonEqual((left as Record<string, unknown>)[key], rightRecord[key])
  )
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
