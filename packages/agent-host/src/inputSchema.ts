/** The bounded JSON Schema vocabulary used by shared input contracts. */
type InputSchema = {
  type?: 'object' | 'array' | 'string' | 'integer' | 'boolean'
  properties?: Readonly<Record<string, InputSchema>>
  required?: readonly string[]
  additionalProperties?: boolean | InputSchema
  propertyNames?: InputSchema
  items?: InputSchema
  anyOf?: readonly InputSchema[]
  oneOf?: readonly InputSchema[]
  const?: string | number | boolean
  enum?: readonly (string | number)[]
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  minLength?: number
  maxLength?: number
  minProperties?: number
  pattern?: string
  description?: string
  examples?: readonly unknown[]
}

/** Infer the public input type from the schema used for advertising and validation. */
export type InputValue<S extends InputSchema> = S extends { const: infer C }
  ? C
  : S extends { enum: readonly (infer E)[] }
    ? E
    : S extends { type: 'string' }
      ? string
      : S extends { type: 'integer' }
        ? number
        : S extends { type: 'boolean' }
          ? boolean
          : S extends {
                type: 'array'
                items: infer I extends InputSchema
                minItems: 2
                maxItems: 2
              }
            ? [InputValue<I>, InputValue<I>]
            : S extends { type: 'array'; items: infer I extends InputSchema }
              ? InputValue<I>[]
              : S extends {
                    type: 'object'
                    properties: infer P extends Record<string, InputSchema>
                    required: readonly (infer R)[]
                  }
                ? { [K in keyof P as K extends R ? K : never]: InputValue<P[K]> } & {
                    [K in keyof P as K extends R ? never : K]?: InputValue<P[K]>
                  }
                : S extends { type: 'object'; additionalProperties: infer V extends InputSchema }
                  ? Record<string, InputValue<V>>
                  : S extends { anyOf: readonly (infer U extends InputSchema)[] }
                    ? InputValue<U>
                    : unknown

export function inputObject<
  const P extends Record<string, InputSchema>,
  const R extends readonly (keyof P & string)[]
>(properties: P, required: R) {
  return { type: 'object', properties, required, additionalProperties: false } as const
}

/** No coercion, default injection, stripping unknown fields or mutation of caller data. */
export function validateInput(schema: InputSchema, value: unknown, path = 'input'): string | null {
  if (schema.anyOf) {
    // Prefer a discriminated operation's precise field error over every other variant's error.
    const op = value && typeof value === 'object' && 'op' in value ? value.op : undefined
    const variant = schema.anyOf.find(
      entry => entry.properties?.op?.const === op && op !== undefined
    )
    if (variant) return validateInput(variant, value, path)
    if (!schema.anyOf.some(entry => validateInput(entry, value, path) === null))
      return `${path} does not match an allowed input variant.`
  }
  if (
    schema.oneOf &&
    schema.oneOf.filter(entry => validateInput(entry, value, path) === null).length !== 1
  ) {
    return `${path} must match exactly one alternative (${schema.oneOf
      .map(entry => entry.required?.join(', '))
      .filter(Boolean)
      .join(' or ')}).`
  }
  if (schema.const !== undefined && value !== schema.const)
    return `${path} must be ${JSON.stringify(schema.const)}.`
  if (schema.enum && !schema.enum.includes(value as string | number))
    return `${path} must be one of ${schema.enum.join(', ')}.`
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value))
      return `${path} must be an integer.`
    if (schema.minimum !== undefined && value < schema.minimum)
      return `${path} must be at least ${schema.minimum}.`
    if (schema.maximum !== undefined && value > schema.maximum)
      return `${path} must be at most ${schema.maximum}.`
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') return `${path} must be a boolean.`
  if (schema.type === 'string') {
    if (typeof value !== 'string') return `${path} must be a string.`
    if (schema.minLength !== undefined && [...value].length < schema.minLength)
      return `${path} must contain at least ${schema.minLength} character(s).`
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength)
      return `${path} must contain at most ${schema.maxLength} character(s).`
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value))
      return `${path} must match ${schema.pattern}.`
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array.`
    if (schema.minItems !== undefined && value.length < schema.minItems)
      return `${path} needs at least ${schema.minItems} item(s).`
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      return `${path} allows at most ${schema.maxItems} item(s).`
    if (schema.items) {
      for (const [index, entry] of value.entries()) {
        const error = validateInput(schema.items, entry, `${path}[${index}]`)
        if (error) return error
      }
    }
  }
  if (schema.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value)))
    return `${path} must be an object.`
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) return `${path}.${key} is required.`
    }
    if (schema.minProperties !== undefined && Object.keys(record).length < schema.minProperties)
      return `${path} needs at least ${schema.minProperties} property.`
    for (const [key, entry] of Object.entries(record)) {
      const property =
        schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, key)
          ? schema.properties[key]
          : undefined
      if (!property && schema.additionalProperties === false)
        return `${path}.${key} is not an allowed field.`
      const keyError =
        schema.propertyNames &&
        validateInput(schema.propertyNames, key, `${path} key ${JSON.stringify(key)}`)
      if (keyError) return keyError
      const child =
        property ??
        (typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined)
      const error = child && validateInput(child, entry, `${path}.${key}`)
      if (error) return error
    }
  }
  return null
}
