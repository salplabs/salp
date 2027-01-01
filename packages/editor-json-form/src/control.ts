import { ARRAY, LITERAL, type Tape } from '@salplabs/json-source/tape'
import type { FormSchema } from './formSchema'
import { lineOf, type ValueType } from './formText'

/** How a value is shown and edited. */
export const GROUP = 0
export const LIST = 1
export const TOGGLE = 2
export const NUMBER = 3
export const TEXT = 4
export const CHOICE = 5
export const CODE = 6
export const COLOR = 7
export const VECTOR = 8
/** Null, which can only become something else. */
export const NOTHING = 9

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** Two to four numbers that belong together, such as a size. They are edited in one row. */
export function isVector(
  tape: Tape,
  entry: number,
  schema: FormSchema | null,
  comments: Tape['comments'] | undefined
): boolean {
  if (!schema || tape.kind(entry) !== ARRAY) return false
  const { min_items: size, max_items } = schema.constraints
  if (size === undefined || size !== max_items || size < 2 || size > 4) return false
  const end = tape.after(entry)
  if (end - entry - 1 !== size) return false
  if (comments?.count) {
    const i = comments.lowerBound(tape.start(entry))
    if (i < comments.count && comments.start(i) < tape.end(entry)) return false
  }
  for (let at = entry + 1; at < end; at++)
    if (tape.kind(at) !== LITERAL || !/^[-\d]/.test(lineOf(tape, at, 2))) return false
  return true
}

export function controlFor(
  type: ValueType,
  schema: FormSchema | null,
  text: string,
  isVectorLike = false
): number {
  switch (type) {
    case 'object':
      return GROUP
    case 'array':
      return isVectorLike ? VECTOR : LIST
    case 'boolean':
      return TOGGLE
    case 'number':
      return schema?.options.length ? CHOICE : NUMBER
    case 'null':
      return NOTHING
  }
  if (schema?.embeddedLanguages.length) return CODE
  const format = schema?.constraints.format
  if (format === 'color' || format === 'color-hex' || (!schema?.options.length && HEX.test(text)))
    return COLOR
  return schema && (schema.options.length || schema.examples.length || schema.reference)
    ? CHOICE
    : TEXT
}

export interface NumberRange {
  readonly low: number
  readonly high: number
  /** Both ends are known, so a bar can show where the number is. */
  readonly isBounded: boolean
  readonly step: number
  readonly isInteger: boolean
}

const WIDEST_RANGE = 10_000

export function rangeOf(schema: FormSchema | null, value = 0): NumberRange {
  const constraints = schema?.constraints ?? {}
  const low = constraints.minimum ?? constraints.exclusive_minimum ?? -Infinity
  const high = constraints.maximum ?? constraints.exclusive_maximum ?? Infinity
  const width = high - low
  const isInteger = !!schema?.types.includes('integer') && !schema.types.includes('number')
  const isSmall = width <= 1
  const step =
    constraints.multiple_of ??
    (isInteger ? 1 : isSmall ? 0.01 : Number.isInteger(value) && value ? 1 : 0.1)
  return { low, high, isBounded: width > 0 && width <= WIDEST_RANGE, step, isInteger }
}

/** A number that the range allows, without the noise that adding small steps leaves behind. */
export function fitted(value: number, { low, high, isInteger }: NumberRange): number {
  const number = isInteger ? Math.round(value) : Number(value.toFixed(6))
  return Math.min(high, Math.max(low, number))
}
