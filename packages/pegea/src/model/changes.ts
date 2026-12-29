import { CHUNK_SIZE, type Text } from '../text/text'

/** Mapping positions needs only the length of the inserted text. */
export interface ChangeRange {
  readonly from: number
  readonly to: number
  readonly insert: Pick<Text, 'length'>
}

export interface Change extends ChangeRange {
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
    let { from, to, insert } = changes[index]!
    // Limit both the gap copied per edit and the string built per batch.
    // Large pastes keep their own trees. Reversed ranges go to replace for validation.
    let tail = ''
    while (index && from <= to && insert.length <= 64 && tail.length < CHUNK_SIZE) {
      const previous = changes[index - 1]!
      if (from - previous.to > 64 || previous.insert.length > 64 || previous.from > previous.to)
        break
      tail = text.slice(previous.to, from) + insert.toString() + tail
      from = previous.from
      insert = previous.insert
      index--
    }
    text = text.replace(from, to, tail ? text.create(insert.toString() + tail) : insert)
  }
  return text
}

/** Consecutive identical replacements can share one immutable tree. */
export function repeatedText(text: Text) {
  let previous: string | undefined
  let value: Text
  return (source: string) => {
    if (source !== previous) {
      previous = source
      value = text.create(source)
    }
    return value
  }
}

/** The changes that restore `before` from the text these changes produced. */
export function invertChanges(before: Text, changes: Changes): Changes {
  let shift = 0
  const create = repeatedText(before)
  return changes.map(({ from, to, insert }) => {
    const start = from + shift
    shift += insert.length - (to - from)
    return {
      from: start,
      to: start + insert.length,
      insert: to - from <= 64 ? create(before.slice(from, to)) : before.cut(from, to)
    }
  })
}

/**
 * Where a position ends up. At an insertion, `side` keeps it before (-1) or moves it after (1)
 * the new text.
 */
export function mapPosition(
  position: number,
  changes: readonly ChangeRange[],
  side: -1 | 1
): number {
  return mapPositionFrom(position, changes, side, 0, 0)
}

/** Map from the first change still in range, with earlier changes already counted. */
export function mapPositionFrom(
  position: number,
  changes: readonly ChangeRange[],
  side: -1 | 1,
  index: number,
  shift: number
): number {
  // Runs for every mark near an edit, too rarely for an iterator to be optimized away.
  for (; index < changes.length; index++) {
    const { from, to, insert } = changes[index]!
    if (from > position || (from === position && to > from)) break
    if (to > position || (to === position && side < 0))
      return from + shift + (side > 0 ? insert.length : 0)
    shift += insert.length - (to - from)
  }
  return position + shift
}

/** The one edit between a text and a string. */
export function changesTo(text: Text, next: string): Changes {
  const shorter = Math.min(text.length, next.length)
  let start = text.common(0, next, 0, shorter)
  if (start === text.length && start === next.length) return []
  let end = text.common(text.length, next, next.length, shorter - start, true)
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
    const earlier = previous[0]!
    const { from, to, insert } = inverse[0]!
    let merged: Change | undefined
    if (!insert.length && !earlier.insert.length && from === earlier.to)
      merged = { from: earlier.from, to, insert }
    else if (from === to && earlier.from === earlier.to) {
      if (from === earlier.from - insert.length)
        merged = { from, to, insert: insert.append(earlier.insert) }
      else if (from === earlier.from) merged = { from, to, insert: earlier.insert.append(insert) }
    }
    if (merged) {
      steps[steps.length - 1] = [merged]
      return
    }
  }
  steps.push(inverse)
}
