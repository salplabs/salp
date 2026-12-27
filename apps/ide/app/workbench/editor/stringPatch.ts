import type { ResourceTransaction } from '@salpland/ide-core/workspace'

/** Compact text edit retained instead of full before/after document copies. */
export type StringPatch = {
  transaction?: ResourceTransaction
  from: number
  deleted: string
  inserted: string
  label?: string
}

/** Diff `before` → `after` into a single contiguous patch (common prefix/suffix). */
export function diffStrings(before: string, after: string): StringPatch {
  let prefix = 0
  const maxPrefix = Math.min(before.length, after.length)
  while (prefix < maxPrefix && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++

  let suffix = 0
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix)
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - suffix - 1) === after.charCodeAt(after.length - suffix - 1)
  )
    suffix++

  return {
    from: prefix,
    deleted: before.slice(prefix, before.length - suffix),
    inserted: after.slice(prefix, after.length - suffix)
  }
}

export function applyStringPatch(
  source: string,
  patch: StringPatch,
  direction: 'forward' | 'reverse'
): string {
  if (direction === 'forward') {
    return (
      source.slice(0, patch.from) + patch.inserted + source.slice(patch.from + patch.deleted.length)
    )
  }
  return (
    source.slice(0, patch.from) + patch.deleted + source.slice(patch.from + patch.inserted.length)
  )
}
