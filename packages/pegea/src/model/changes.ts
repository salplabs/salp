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
  // Runs for every mark near an edit, too rarely for an iterator to be optimized away.
  for (let index = 0; index < changes.length; index++) {
    const { from, to, insert } = changes[index]!
    if (from > position || (from === position && to > from)) break
    if (to > position || (to === position && side < 0))
      return from + shift + (side > 0 ? insert.length : 0)
    shift += insert.length - (to - from)
  }
  return position + shift
}

/**
 * The change that turns a text into a string: everything between what both start and end with.
 * Whole chunks are compared at once, and only the two that differ character by character.
 */
export function changesTo(text: Text, next: string): Changes {
  const chunks = [...text.chunks()]
  const shorter = Math.min(text.length, next.length)
  let start = 0
  let index = 0
  while (index < chunks.length && next.startsWith(chunks[index]!, start))
    start += chunks[index++]!.length
  if (start === text.length && start === next.length) return []
  const first = chunks[index]
  for (let at = 0; first && start < shorter && next[start] === first[at]; at++) start++

  let end = 0
  index = chunks.length - 1
  while (
    index >= 0 &&
    chunks[index]!.length <= shorter - start - end &&
    next.endsWith(chunks[index]!, next.length - end)
  )
    end += chunks[index--]!.length
  const last = chunks[index]
  for (
    let at = 1;
    last && end < shorter - start && next[next.length - 1 - end] === last.at(-at);
    at++
  )
    end++
  // Characters that take two units are only replaced as a whole.
  if ((next.charCodeAt(start - 1) & 0xfc00) === 0xd800) start--
  if ((next.charCodeAt(next.length - end) & 0xfc00) === 0xdc00) end--
  const insert = text.create(next.slice(start, next.length - end))
  return [{ from: start, to: text.length - end, insert }]
}

/**
 * Adds the changes that revert an edit to those that revert the edits before it. Text typed or
 * deleted in a row reverts as one change, however long it gets.
 */
export function addInverse(steps: Changes[], inverse: Changes): void {
  const previous = steps.at(-1)
  if (previous?.length === 1 && inverse.length === 1) {
    const [earlier] = previous as [Change]
    const [later] = inverse as [Change]
    let merged: Change | undefined
    if (!later.insert.length && !earlier.insert.length && later.from === earlier.to)
      merged = { from: earlier.from, to: later.to, insert: later.insert }
    else if (later.from === later.to && earlier.from === earlier.to) {
      if (later.from === earlier.from - later.insert.length)
        merged = { from: later.from, to: later.from, insert: later.insert.append(earlier.insert) }
      else if (later.from === earlier.from)
        merged = { from: later.from, to: later.from, insert: earlier.insert.append(later.insert) }
    }
    if (merged) {
      steps[steps.length - 1] = [merged]
      return
    }
  }
  steps.push(inverse)
}
