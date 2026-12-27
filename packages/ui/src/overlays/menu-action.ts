import type { MenuItem } from './menu-types'

/** Resolve a queued leaf against current descriptors; every ancestor must still be available. */
export function resolveMenuAction(
  groups: readonly (readonly MenuItem[])[],
  path: readonly string[],
  disabled = false
): MenuItem | undefined {
  if (disabled || !path.length) return undefined
  let item: MenuItem | undefined
  for (const id of path) {
    item = groups.flat().find(candidate => candidate.id === id)
    if (!item || item.disabled || item.loading) return undefined
    groups = item.children ?? []
  }
  return item?.children?.some(group => group.length) ? undefined : item
}
