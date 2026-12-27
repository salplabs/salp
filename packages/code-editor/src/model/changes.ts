import type { Text } from '../text/text'

export interface Change {
  readonly from: number
  readonly to: number
  readonly insert: Text
}

/**
 * Edits that happen at once. All positions refer to the text before any of them, and the changes
 * are sorted and do not overlap.
 */
export type Changes = readonly Change[]

export function sortChanges(changes: Changes): Changes {
  if (changes.length < 2) return changes
  const sorted = changes.toSorted((a, b) => a.from - b.from || a.to - b.to)
  for (let index = 1; index < sorted.length; index++)
    if (sorted[index]!.from < sorted[index - 1]!.to) throw new RangeError('Changes overlap')
  return sorted
}

export function applyChanges(text: Text, changes: Changes): Text {
  for (let index = changes.length - 1; index >= 0; index--) {
    const { from, to, insert } = changes[index]!
    text = text.replace(from, to, insert)
  }
  return text
}

/** The changes that restore `before` from the text these changes produced. */
export function invertChanges(before: Text, changes: Changes): Changes {
  let shift = 0
  return changes.map(({ from, to, insert }) => {
    const start = from + shift
    shift += insert.length - (to - from)
    return { from: start, to: start + insert.length, insert: before.cut(from, to) }
  })
}

/**
 * Where a position ends up. At an insertion, `side` keeps it before (-1) or moves it after (1)
 * the new text.
 */
export function mapPosition(position: number, changes: Changes, side: -1 | 1): number {
  let shift = 0
  for (const { from, to, insert } of changes) {
    if (from > position || (from === position && to > from)) break
    if (to > position || (to === position && side < 0))
      return from + shift + (side > 0 ? insert.length : 0)
    shift += insert.length - (to - from)
  }
  return position + shift
}
