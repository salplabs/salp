/**
 * Structural equality for JSON-compatible values. Matches
 * `JSON.stringify(a) === JSON.stringify(b)` for plain JSON data, including its
 * treatment of `undefined`: object properties whose value is `undefined` are
 * ignored on both sides (stringify omits them). Array elements that are
 * `undefined` still compare strictly (stringify renders them as `null`).
 *
 * Only plain objects (prototype `Object.prototype` or `null`) are walked.
 * Host objects such as `Date` / `Map` compare unequal unless identical by
 * reference, matching studio callers that only pass JSON trees.
 *
 * Object key order is significant (stringify serializes insertion order), so
 * callers comparing semantically-equal-but-reordered objects must normalize
 * first. Returns without allocating the two full document strings.
 */
export function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return a === undefined && b === undefined
  if (typeof a !== typeof b || a === null || b === null) return false

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((entry, index) => jsonEquals(entry, b[index]))
  }

  if (typeof a !== 'object' || typeof b !== 'object') {
    // Non-null primitives that fail strict equality are different, except two
    // NaNs which stringify as the same value.
    return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)
  }

  if (!isPlainObject(a) || !isPlainObject(b)) return false

  const recordA = a as Record<string, unknown>
  const recordB = b as Record<string, unknown>
  const keysA = ownDefinedKeys(recordA)
  const keysB = ownDefinedKeys(recordB)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key, index) => keysB[index] === key && jsonEquals(recordA[key], recordB[key]))
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function ownDefinedKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).filter(key => record[key] !== undefined)
}
