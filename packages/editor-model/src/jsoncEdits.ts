/**
 * Small comment-preserving JSONC edits the studio's file editors share:
 * setting a value below missing objects, moving an array item, writing
 * numbers and booleans as literals, and lists of bone rules (a pattern and a
 * value) in either form the game reads.
 */
import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  childPointer,
  jsoncArrayLength,
  jsoncNodeValue,
  moveJsoncArrayItem,
  removeJsoncNode,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'

type Json = Record<string, unknown>
export const isJsonObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** A value as an editor field shows it: numbers and booleans as their text. */
export const fieldText = (value: unknown) =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : ''

/**
 * What a field holds once written: numbers and booleans as JSON literals,
 * so `1` stays a number and `true` a boolean; anything else as Molang text.
 */
export function fieldLiteral(value: string): string | number | boolean {
  const trimmed = value.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return Number(trimmed)
  return value
}

/**
 * Set `keys` below `base`, creating the objects on the way that are missing;
 * `undefined` removes the last key (and leaves the objects above it).
 */
export function putJsoncValue(
  source: string,
  base: string,
  keys: readonly string[],
  value: unknown
): string | null {
  let pointer = base
  for (const [index, key] of keys.entries()) {
    const next = childPointer(pointer, key)
    if (jsoncNodeValue(source, next) === undefined) {
      if (value === undefined) return source
      const rest = keys
        .slice(index + 1)
        .reduceRight<unknown>((inner, name) => ({ [name]: inner }), value)
      return appendJsoncObjectProperty(source, pointer, key, rest)
    }
    pointer = next
  }
  return value === undefined
    ? removeJsoncNode(source, pointer)
    : replaceJsoncValue(source, pointer, value)
}

/** Move the array item at `from` to `to`, the others shifting to make room. */
export function moveJsoncItem(
  source: string,
  list: string,
  from: number,
  to: number
): string | null {
  const length = jsoncArrayLength(source, list)
  if (from < 0 || to < 0 || from >= length || to >= length) return null
  let next = source
  let at = from
  while (at !== to) {
    const step = to > at ? 1 : -1
    const moved = moveJsoncArrayItem(next, childPointer(list, at), step)
    if (!moved) return null
    next = moved.source
    at += step
  }
  return next
}

/** A bone rule: a bone name or pattern, and the material or condition it sets. */
export type BoneRule = { pattern: string; value: string }

/**
 * Edits of a list of bone rules, whichever form it is written in. Indices
 * count rules in the order they are written.
 */
export type BoneRuleEdits = {
  read(source: string): BoneRule[]
  /** Whether a later rule wins over an earlier one matching the same bone. */
  ordered: boolean
  /** Whether the rules can be reordered as written now. */
  movable(source: string): boolean
  add(source: string, pattern: string, value: string): string | null
  setPattern(source: string, index: number, pattern: string): string | null
  setValue(source: string, index: number, value: string): string | null
  remove(source: string, index: number): string | null
  move(source: string, from: number, to: number): string | null
}

type RuleOptions = {
  /** Write values as literals (`true`, `0`) rather than text. */
  literal?: boolean
  /** Make the parent writable first (a string becoming an object); null when it cannot be. */
  prepare?: (source: string) => string | null
}

export function canMoveBoneRules(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(entry => isJsonObject(entry) && Object.keys(entry).length === 1)
  )
}

/**
 * Rules written as an array of objects (`[{ "*": "Material.default" }]`),
 * applied in order: a later rule wins. A rule moves only while it has its
 * object to itself.
 */
export function arrayBoneRules(
  parent: string,
  key: string,
  options: RuleOptions = {}
): BoneRuleEdits {
  const list = childPointer(parent, key)
  const write = (value: string) => (options.literal ? fieldLiteral(value) : value)
  const read = (source: string) => {
    const rules: BoneRule[] = []
    const value = jsoncNodeValue(source, list)
    for (const entry of Array.isArray(value) ? value : [])
      if (isJsonObject(entry))
        for (const [pattern, rule] of Object.entries(entry))
          rules.push({ pattern, value: fieldText(rule) })
    return rules
  }
  /** A rule's object and key, by index into the flattened rules. */
  const locate = (source: string, index: number) => {
    const value = jsoncNodeValue(source, list)
    if (!Array.isArray(value)) return null
    let seen = 0
    for (const [item, entry] of value.entries()) {
      const keys = isJsonObject(entry) ? Object.keys(entry) : []
      if (index < seen + keys.length)
        return {
          item: childPointer(list, item),
          key: keys[index - seen]!,
          single: keys.length === 1
        }
      seen += keys.length
    }
    return null
  }
  const movable = (source: string) => canMoveBoneRules(jsoncNodeValue(source, list))
  return {
    read,
    ordered: true,
    movable,
    add(source, pattern, value) {
      if (!pattern.trim()) return null
      const rule = { [pattern]: write(value) }
      return jsoncNodeValue(source, list) === undefined
        ? appendJsoncObjectProperty(source, parent, key, [rule])
        : appendJsoncArrayItem(source, list, rule)
    },
    setPattern(source, index, pattern) {
      const located = locate(source, index)
      return located && pattern.trim()
        ? renameJsoncProperty(source, childPointer(located.item, located.key), pattern)
        : null
    },
    setValue(source, index, value) {
      const located = locate(source, index)
      return located
        ? replaceJsoncValue(source, childPointer(located.item, located.key), write(value))
        : null
    },
    remove(source, index) {
      const located = locate(source, index)
      if (!located) return null
      return removeJsoncNode(
        source,
        located.single ? located.item : childPointer(located.item, located.key)
      )
    },
    move(source, from, to) {
      return movable(source) ? moveJsoncItem(source, list, from, to) : null
    }
  }
}

/**
 * Rules written as one object (`{ "lid": "q.block_state('open')" }`): one
 * rule per bone, so order does not matter and they do not move.
 */
export function objectBoneRules(
  parent: string,
  key: string,
  options: RuleOptions = {}
): BoneRuleEdits {
  const object = childPointer(parent, key)
  const write = (value: string) => (options.literal ? fieldLiteral(value) : value)
  const read = (source: string) => {
    const value = jsoncNodeValue(source, object)
    return isJsonObject(value)
      ? Object.entries(value).map(([pattern, rule]) => ({ pattern, value: fieldText(rule) }))
      : []
  }
  const patternAt = (source: string, index: number) => read(source)[index]?.pattern ?? null
  return {
    read,
    ordered: false,
    movable: () => false,
    add(source, pattern, value) {
      if (!pattern.trim() || read(source).some(rule => rule.pattern === pattern)) return null
      const ready = options.prepare ? options.prepare(source) : source
      return ready && putJsoncValue(ready, parent, [key, pattern], write(value))
    },
    setPattern(source, index, pattern) {
      const from = patternAt(source, index)
      return from && pattern.trim()
        ? renameJsoncProperty(source, childPointer(object, from), pattern)
        : null
    },
    setValue(source, index, value) {
      const from = patternAt(source, index)
      return from ? replaceJsoncValue(source, childPointer(object, from), write(value)) : null
    },
    remove(source, index) {
      const from = patternAt(source, index)
      return from ? removeJsoncNode(source, childPointer(object, from)) : null
    },
    move: () => null
  }
}
