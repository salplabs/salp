import {
  type Jsonc,
  appendJsoncObjectProperty,
  childPointer,
  hasJsoncValue,
  jsoncNodeValue,
  lastPointerSegmentOf,
  parentPointerOf,
  pointerSegments,
  replaceJsoncValue
} from '@salpland/json-source'
import { isMolangExpressionObject, preserveMolangVersions } from '@salpland/molang/json'

/** Create missing parent objects along `pointer`. */
function ensureObjectPath(source: Jsonc, pointer: string): Jsonc | null {
  let current = ''
  let result = source
  for (const segment of pointerSegments(pointer)) {
    current = childPointer(current, segment)
    if (hasJsoncValue(result, current)) continue
    const next = appendJsoncObjectProperty(result, parentPointerOf(current), segment, {})
    if (!next) return null
    result = next
  }
  return result
}

/** Set a value, creating parents and keeping `{ expression, version }` wrappers. */
export function setJsoncPath(source: Jsonc, pointer: string, value: unknown): Jsonc | null {
  const previous = jsoncNodeValue(source, pointer)
  if (
    isMolangExpressionObject(previous) &&
    (typeof value === 'string' || typeof value === 'number')
  )
    return replaceJsoncValue(source, childPointer(pointer, 'expression'), String(value))
  const next = preserveMolangVersions(previous, value)
  if (previous !== undefined) return replaceJsoncValue(source, pointer, next)
  const parent = parentPointerOf(pointer)
  const prepared = ensureObjectPath(source, parent)
  if (!prepared) return null
  return appendJsoncObjectProperty(prepared, parent, lastPointerSegmentOf(pointer), next)
}
