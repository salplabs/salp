/** The bones that inherit a lock from an ancestor. */
export function bonesUnderLocks(
  bones: readonly { name: string; parent?: string }[],
  locks: Readonly<Record<string, boolean>>
): ReadonlySet<string> {
  const inherited = new Set<string>()
  if (!bones.some(bone => locks[bone.name] === true)) return inherited
  const parents = new Map(bones.map(bone => [bone.name, bone.parent]))
  for (const { name } of bones) {
    const seen = new Set<string>()
    let parent = parents.get(name)
    while (parent && !seen.has(parent)) {
      if (locks[parent] === true || inherited.has(parent)) {
        inherited.add(name)
        break
      }
      seen.add(parent)
      parent = parents.get(parent)
    }
  }
  return inherited
}

/** Toggle one session-only lock without mutating the input object. */
export function toggleLockState(
  locks: Readonly<Record<string, boolean>>,
  key: string
): Record<string, boolean> {
  const next = { ...locks }
  if (next[key] === true) delete next[key]
  else next[key] = true
  return next
}

/** Move a bone's session-only lock keys together with a bone rename. */
export function renameElementLockKeys(
  locks: Readonly<Record<string, boolean>>,
  from: string,
  to: string
): Record<string, boolean> {
  if (!from || !to || from === to) return { ...locks }
  const next: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(locks)) {
    const renamed =
      key === from ? to : key.startsWith(`${from}#`) ? `${to}${key.slice(from.length)}` : key
    next[renamed] = value
  }
  return next
}

/** Guard a proposed reparent against self-parenting and ancestor cycles. */
export function wouldCreateHierarchyCycle(
  name: string,
  proposedParent: string | undefined,
  parents: Pick<ReadonlyMap<string, string | undefined>, 'get'>
): boolean {
  let current = proposedParent
  const seen = new Set<string>()
  while (current && !seen.has(current)) {
    if (current === name) return true
    seen.add(current)
    current = parents.get(current)
  }
  return false
}
