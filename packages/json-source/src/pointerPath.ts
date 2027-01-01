export const invalidEscape = /~(?![01])/
const indexName = /^\d+$/

export function isMemberPointer(pointer: string): boolean {
  return pointer.startsWith('/') && !(pointer.includes('~') && invalidEscape.test(pointer))
}

/** A typed path can request a numeric object key. A pointer infers an array. */
export function missingBranch(
  path: readonly (string | number)[],
  first: number,
  value: unknown,
  typed: boolean
): unknown {
  for (let i = path.length - 1; i > first; i--) {
    const key = path[i]!
    if (typeof key === 'number' || (!typed && indexName.test(key))) {
      if (Number(key) !== 0) return undefined
      value = [value]
    } else value = { [key]: value }
  }
  return value
}

export function arrayIndex(name: string): number {
  return indexName.test(name) ? Number(name) : Infinity
}
