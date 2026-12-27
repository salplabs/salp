/** Bedrock's serialized Molang expression. Preview execution uses current semantics. */
export type VersionedMolangExpression = { expression: string; version: number }

export type NormalizedMolang<T> = T extends VersionedMolangExpression
  ? string
  : T extends object
    ? { [K in keyof T]: NormalizedMolang<T[K]> }
    : T

export function isMolangExpressionObject(value: unknown): value is VersionedMolangExpression {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const object = value as Record<string, unknown>
  return (
    typeof object.expression === 'string' &&
    Object.keys(object).every(key => key === 'expression' || key === 'version') &&
    typeof object.version === 'number' &&
    Number.isInteger(object.version) &&
    object.version >= 0
  )
}

/**
 * Unwrap expressions in JSON input without mutating the authored document.
 * Retain unchanged branches so preview caches can continue using their identities.
 * Require a version to distinguish wrappers from `{ expression: '...' }` events.
 * Objects with other fields remain ordinary objects.
 */
export function normalizeMolangExpressions<T>(value: T): NormalizedMolang<T> {
  return normalize(value) as NormalizedMolang<T>
}

function normalize(value: unknown): unknown {
  if (isMolangExpressionObject(value)) return value.expression
  if (!value || typeof value !== 'object') return value
  // Keep the traversal off the call stack for deeply nested inline particle events.
  type Frame = {
    source: Record<string, unknown>
    keys: string[]
    index: number
    copy?: Record<string, unknown>
  }
  const stack: Frame[] = []
  const active = new Set<object>()
  const push = (source: object) => {
    if (active.has(source)) throw new TypeError('Circular Molang JSON')
    active.add(source)
    stack.push({ source: source as Record<string, unknown>, keys: Object.keys(source), index: 0 })
  }
  push(value)
  while (stack.length) {
    const frame = stack[stack.length - 1]!
    let entry: unknown
    if (frame.index < frame.keys.length) {
      entry = frame.source[frame.keys[frame.index++]!]
      if (isMolangExpressionObject(entry)) entry = entry.expression
      else if (entry && typeof entry === 'object') {
        push(entry)
        continue
      } else continue
    } else {
      stack.pop()
      active.delete(frame.source)
      entry = frame.copy ?? frame.source
      if (!stack.length) return entry
      if (!frame.copy) continue
    }
    const parent = stack[stack.length - 1]!
    parent.copy ??= Array.isArray(parent.source)
      ? (parent.source.slice() as unknown as Record<string, unknown>)
      : { ...parent.source }
    parent.copy[parent.keys[parent.index - 1]!] = entry
  }
}

/** Reapply authored wrapper versions when an inspector edits normalized values. */
export function preserveMolangVersions(previous: unknown, value: unknown): unknown {
  if (
    isMolangExpressionObject(previous) &&
    (typeof value === 'string' || typeof value === 'number')
  ) {
    return { ...previous, expression: String(value) }
  }
  if (Array.isArray(previous) && Array.isArray(value)) {
    return value.map((entry, index) => preserveMolangVersions(previous[index], entry))
  }
  if (
    previous &&
    value &&
    typeof previous === 'object' &&
    typeof value === 'object' &&
    !Array.isArray(previous) &&
    !Array.isArray(value)
  ) {
    const old = previous as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, preserveMolangVersions(old[key], entry)])
    )
  }
  return value
}
