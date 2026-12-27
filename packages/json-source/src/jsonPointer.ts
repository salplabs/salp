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
  let value = root
  for (const segment of pointer ? pointerSegments(pointer) : []) {
    if (Array.isArray(value)) value = value[Number(segment)]
    else if (value && typeof value === 'object')
      value = Object.hasOwn(value, segment)
        ? (value as Record<string, unknown>)[segment]
        : undefined
    else return undefined
  }
  return value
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
