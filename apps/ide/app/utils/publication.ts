/** Whether two lists, records or sets hold the same values. */
export function sameContents(before: unknown, next: unknown): boolean {
  if (before === next) return true
  if (!before || !next || typeof before !== 'object' || typeof next !== 'object') return false
  const kind = Object.getPrototypeOf(next)
  if (kind !== Object.getPrototypeOf(before)) return false
  if (next instanceof Set) {
    const known = before as Set<unknown>
    if (known.size !== next.size) return false
    for (const value of next) if (!known.has(value)) return false
    return true
  }
  if (kind !== Object.prototype && kind !== Array.prototype) return false
  const known = before as Record<string, unknown>
  const current = next as Record<string, unknown>
  let count = 0
  for (const key in current) {
    if (known[key] !== current[key] || !(key in known)) return false
    count += 1
  }
  for (const _key in known) count -= 1
  return count === 0
}

/**
 * Keeps every item that an earlier publication already has with the same values, and its list if
 * all are the same. So a change reaches only the readers of what changed. `next` is a fresh copy;
 * `lists` names the fields that hold a list or record of their own.
 */
export function keepUnchanged<Item extends { id: string }>(
  before: Item[] | undefined,
  next: Item[],
  ...lists: (keyof Item)[]
): Item[] {
  if (!before?.length) return before && !next.length ? before : next
  const known = new Map(before.map(item => [item.id, item]))
  for (const [index, item] of next.entries()) {
    const earlier = known.get(item.id)
    if (!earlier) continue
    for (const list of lists)
      if (item[list] && sameContents(earlier[list], item[list])) item[list] = earlier[list]
    if (sameContents(earlier, item)) next[index] = earlier
  }
  return sameContents(before, next) ? before : next
}
