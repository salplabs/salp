import { arrayIndex, isMemberPointer, missingBranch } from './pointerPath'

export function escapePointerSegment(segment: string): string {
  if (segment.indexOf('~') === -1 && segment.indexOf('/') === -1) return segment
  return segment.replace(/~/g, '~0').replace(/\//g, '~1')
}

export function decodePointerSegment(segment: string): string {
  if (segment.indexOf('~') === -1) return segment
  return segment.replace(/~1/g, '/').replace(/~0/g, '~')
}

export function parentPointerOf(pointer: string): string {
  const index = pointer.lastIndexOf('/')
  return index <= 0 ? '' : pointer.slice(0, index)
}

export function lastPointerSegmentOf(pointer: string): string {
  return decodePointerSegment(pointer.slice(pointer.lastIndexOf('/') + 1))
}

export function pointerSegments(pointer: string): string[] {
  return pointer.split('/').slice(1).map(decodePointerSegment)
}

export function childPointer(base: string, segment: string | number): string {
  return `${base}/${escapePointerSegment(String(segment))}`
}

/** Whether a parsed JSON value is an object (not an array or null). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** The value `pointer` names in a parsed JSON value, or undefined when the path is missing. */
export function valueAtPointer(root: unknown, pointer: string): unknown {
  if (!pointer) return root
  if (!isMemberPointer(pointer)) return undefined
  let value = root
  for (const name of pointerSegments(pointer)) value = member(value, name)
  return value
}

function member(owner: unknown, name: string): unknown {
  if (Array.isArray(owner)) return owner[arrayIndex(name)]
  return isJsonObject(owner) && Object.hasOwn(owner, name) ? owner[name] : undefined
}

/** Creates missing parents, or removes a value with undefined. A failed write leaves root intact. */
export function setAtPointer(root: unknown, pointer: string, value: unknown): boolean {
  if (!isMemberPointer(pointer)) return false
  const path = pointerSegments(pointer)
  let owner = root
  let at = 0
  for (; at < path.length - 1; at++) {
    const next = member(owner, path[at]!)
    if (next === undefined) {
      if (value === undefined) return true
      value = missingBranch(path, at, value, false)
      if (value === undefined) return false
      break
    }
    owner = next
  }
  const name = path[at]!
  if (Array.isArray(owner)) {
    const index = arrayIndex(name)
    if (index > owner.length) return false
    if (value === undefined) owner.splice(index, 1)
    else owner[index] = value
  } else if (!isJsonObject(owner)) return false
  else if (value === undefined) Reflect.deleteProperty(owner, name)
  else setJsonMember(owner, name, value)
  return true
}

/** Like JSON.parse, keep __proto__ as an ordinary writable property. */
export function setJsonMember(owner: Record<string, unknown>, name: string, value: unknown): void {
  if (name === '__proto__')
    Object.defineProperty(owner, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true
    })
  else owner[name] = value
}

/** Whether `pointer` is `scope` or names a value inside it. */
export function isPointerWithin(pointer: string, scope: string): boolean {
  return pointer === scope || pointer.startsWith(`${scope}/`)
}

/**
 * `base`, or the first `base` + `suffix(attempt)` (attempt 1, 2, …) that
 * `isTaken` rejects.
 */
export function uniqueKey(
  base: string,
  isTaken: (key: string) => boolean,
  suffix: (attempt: number) => string
): string {
  let key = base
  for (let attempt = 1; isTaken(key); attempt++) key = `${base}${suffix(attempt)}`
  return key
}
