/** Equal own values, except those of `skip`, which the caller compares. */
export function shallowEqual<View extends object>(
  left: View,
  right: View,
  skip?: keyof View
): boolean {
  let keys = 0
  for (const key in left) {
    if (key !== skip && left[key] !== right[key]) return false
    keys++
  }
  for (const _ in right) keys--
  return keys === 0
}

/** Whether both lists hold equal items, for projections that are made anew from much larger state. */
export function sameItems<Item extends object>(
  left: readonly Item[],
  right: readonly Item[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (!shallowEqual(left[i]!, right[i]!)) return false
  return true
}
