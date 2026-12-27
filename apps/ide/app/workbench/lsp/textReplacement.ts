import type { ChangeDesc, Text } from '@codemirror/state'

type TextReplacement = { from: number; to: number; insert: string }

/**
 * A replacement can move only if its entire span survived in one unchanged
 * gap. Insertions at either edge stay outside it. Two insertions at the same
 * position have no unambiguous order.
 */
export function mapUnchangedRange(
  changes: ChangeDesc | null,
  from: number,
  to: number
): { from: number; to: number } | null {
  if (!changes || changes.empty) return { from, to }
  if (from === to && changes.touchesRange(from)) return null
  let mapped: { from: number; to: number } | null = null
  changes.iterGaps((before, after, length) => {
    if (before <= from && to <= before + length) {
      const shift = after - before
      mapped = { from: from + shift, to: to + shift }
    }
  })
  return mapped
}

/** Comparing whole blocks keeps the scans at string-compare speed. */
const BLOCK = 4096

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

/**
 * The single replacement that turns `previous` into `next`: the span between
 * their common prefix and common suffix, or `null` when they are equal.
 *
 * Visual editors commit whole sources, but one commit usually changes a few
 * characters, so the resulting change keeps the `didChange` notification as
 * small as the edit instead of resending the document. Ends never split a
 * UTF-16 surrogate pair, so the range maps to whole characters on the server.
 */
export function textReplacement(previous: Text, next: string): TextReplacement | null {
  // Joining the rope once is cheaper than comparing it line by line.
  const before = previous.toString()
  if (before === next) return null
  const shorter = Math.min(before.length, next.length)

  let prefix = 0
  while (
    prefix + BLOCK <= shorter &&
    before.slice(prefix, prefix + BLOCK) === next.slice(prefix, prefix + BLOCK)
  )
    prefix += BLOCK
  while (prefix < shorter && before.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++
  if (prefix > 0 && isHighSurrogate(next.charCodeAt(prefix - 1))) prefix--

  // The suffix may not overlap the prefix on either side.
  const limit = shorter - prefix
  let suffix = 0
  while (
    suffix + BLOCK <= limit &&
    before.slice(before.length - suffix - BLOCK, before.length - suffix) ===
      next.slice(next.length - suffix - BLOCK, next.length - suffix)
  )
    suffix += BLOCK
  while (
    suffix < limit &&
    before.charCodeAt(before.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  )
    suffix++
  if (suffix > 0 && isLowSurrogate(next.charCodeAt(next.length - suffix))) suffix--

  return {
    from: prefix,
    to: before.length - suffix,
    insert: next.slice(prefix, next.length - suffix)
  }
}
