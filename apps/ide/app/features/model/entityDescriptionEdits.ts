/**
 * Edits to a client entity's or attachable's `description`, made in its
 * source text so comments and formatting outside the edited value stay.
 * Each returns the new file, or null when the edit does not fit the file.
 */
import {
  type Jsonc,
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  childPointer,
  jsoncNodeValue,
  moveJsoncItem,
  removeJsoncNode,
  replaceJsoncValue
} from '@salpland/json-source'

/** A place under `description`: object keys and array indices. */
export type DescriptionPath = readonly (string | number)[]

const OWNERS = ['minecraft:client_entity', 'minecraft:attachable']

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** The pointer to the file's `description` object, or null when it has none. */
export function descriptionPointer(file: Jsonc): string | null {
  const root = jsoncNodeValue(file, '')
  if (!isObject(root)) return null
  const owner = OWNERS.find(key => isObject(root[key]))
  if (!owner || !isObject((root[owner] as Record<string, unknown>).description)) return null
  return childPointer(childPointer('', owner), 'description')
}

const pointerTo = (base: string, path: DescriptionPath) =>
  path.reduce<string>((pointer, key) => childPointer(pointer, String(key)), base)

/** The value at `path`, or undefined. */
export function descriptionValue(file: Jsonc, path: DescriptionPath): unknown {
  const base = descriptionPointer(file)
  return base === null ? undefined : jsoncNodeValue(file, pointerTo(base, path))
}

/**
 * Set the value at `path`, creating the objects above it; `undefined`
 * removes it (and nothing else). Removing what is not there changes nothing.
 */
export function setDescriptionValue(
  file: Jsonc,
  path: DescriptionPath,
  value: unknown
): Jsonc | null {
  const base = descriptionPointer(file)
  if (base === null || !path.length) return null
  const pointer = pointerTo(base, path)
  const exists = jsoncNodeValue(file, pointer) !== undefined
  if (value === undefined) return exists ? removeJsoncNode(file, pointer) : file
  if (exists) return replaceJsoncValue(file, pointer, value)
  // The deepest object that exists; what is missing below it is added as one value.
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const parent = pointerTo(base, path.slice(0, depth))
    const container = jsoncNodeValue(file, parent)
    if (container === undefined) continue
    // Only objects grow keys: a missing array index (or a value in the way) does not fit.
    if (!isObject(container)) return null
    const nested = path
      .slice(depth + 1)
      .reduceRight<unknown>((inner, key) => ({ [String(key)]: inner }), value)
    return appendJsoncObjectProperty(file, parent, String(path[depth]), nested)
  }
  return null
}

/** Append `value` to the array at `path`, creating the array when missing. */
export function appendDescriptionItem(
  file: Jsonc,
  path: DescriptionPath,
  value: unknown
): Jsonc | null {
  const current = descriptionValue(file, path)
  if (current === undefined) return setDescriptionValue(file, path, [value])
  if (!Array.isArray(current)) return null
  return appendJsoncArrayItem(file, pointerTo(descriptionPointer(file)!, path), value)
}

/** Move the array item at `from` to `to` in the array at `path`. */
export function moveDescriptionItem(
  file: Jsonc,
  path: DescriptionPath,
  from: number,
  to: number
): Jsonc | null {
  const base = descriptionPointer(file)
  if (base === null) return null
  return moveJsoncItem(file, pointerTo(base, path), from, to)
}
