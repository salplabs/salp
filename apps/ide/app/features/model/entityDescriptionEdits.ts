/**
 * Edits to a client entity's or attachable's `description`, made in its
 * source text so comments and formatting outside the edited value stay.
 * Each returns the new text, or null when the edit does not fit the file.
 */
import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  childPointer,
  jsoncArrayLength,
  jsoncNodeValue,
  moveJsoncArrayItem,
  removeJsoncNode,
  replaceJsoncValue
} from '@salpland/json-source'

/** A place under `description`: object keys and array indices. */
export type DescriptionPath = readonly (string | number)[]

const OWNERS = ['minecraft:client_entity', 'minecraft:attachable']

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The pointer to the file's `description` object, or null when it has none. */
export function descriptionPointer(text: string): string | null {
  const root = jsoncNodeValue(text, '')
  if (!isObject(root)) return null
  const owner = OWNERS.find(key => isObject(root[key]))
  if (!owner || !isObject((root[owner] as Record<string, unknown>).description)) return null
  return childPointer(childPointer('', owner), 'description')
}

const pointerTo = (base: string, path: DescriptionPath) =>
  path.reduce<string>((pointer, key) => childPointer(pointer, String(key)), base)

/** The value at `path`, or undefined. */
export function descriptionValue(text: string, path: DescriptionPath): unknown {
  const base = descriptionPointer(text)
  return base === null ? undefined : jsoncNodeValue(text, pointerTo(base, path))
}

/**
 * Set the value at `path`, creating the objects above it; `undefined`
 * removes it (and nothing else). Removing what is not there changes nothing.
 */
export function setDescriptionValue(
  text: string,
  path: DescriptionPath,
  value: unknown
): string | null {
  const base = descriptionPointer(text)
  if (base === null || !path.length) return null
  const pointer = pointerTo(base, path)
  const exists = jsoncNodeValue(text, pointer) !== undefined
  if (value === undefined) return exists ? removeJsoncNode(text, pointer) : text
  if (exists) return replaceJsoncValue(text, pointer, value)
  // The deepest object that exists; what is missing below it is added as one value.
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const parent = pointerTo(base, path.slice(0, depth))
    const container = jsoncNodeValue(text, parent)
    if (container === undefined) continue
    // Only objects grow keys: a missing array index (or a value in the way) does not fit.
    if (!isObject(container)) return null
    const nested = path
      .slice(depth + 1)
      .reduceRight<unknown>((inner, key) => ({ [String(key)]: inner }), value)
    return appendJsoncObjectProperty(text, parent, String(path[depth]), nested)
  }
  return null
}

/** Append `value` to the array at `path`, creating the array when missing. */
export function appendDescriptionItem(
  text: string,
  path: DescriptionPath,
  value: unknown
): string | null {
  const current = descriptionValue(text, path)
  if (current === undefined) return setDescriptionValue(text, path, [value])
  if (!Array.isArray(current)) return null
  return appendJsoncArrayItem(text, pointerTo(descriptionPointer(text)!, path), value)
}

/** Move the array item at `from` to `to` in the array at `path`. */
export function moveDescriptionItem(
  text: string,
  path: DescriptionPath,
  from: number,
  to: number
): string | null {
  const base = descriptionPointer(text)
  if (base === null) return null
  const pointer = pointerTo(base, path)
  const length = jsoncArrayLength(text, pointer)
  if (from < 0 || to < 0 || from >= length || to >= length) return null
  let next = text
  for (let at = from; at !== to;) {
    const step = to > at ? 1 : -1
    const moved = moveJsoncArrayItem(next, childPointer(pointer, String(at)), step)
    if (!moved) return null
    next = moved.source
    at += step
  }
  return next
}
