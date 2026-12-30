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

/** Copying and lexing this much text takes less time than another edit of the tree. */
const NEARBY = 1024

export function applyChanges(text: Text, changes: Changes): Text {
  for (let index = changes.length - 1; index >= 0; index--) {
    let { from, to, insert } = changes[index]!
    // Limit both the gap copied per edit and the string built per batch.
    // Large pastes keep their own trees. Reversed ranges go to replace for validation.
    let tail = ''
    while (index && tail.length < CHUNK_SIZE) {
      const { from: start, to: end, insert: value } = changes[index - 1]!
      if (from > to || start > end || Math.max(from - end, insert.length, value.length) > NEARBY)
        break
      tail = text.slice(end, from) + insert.toString() + tail
      from = start
      insert = value
      index--
    }
    text = text.replace(from, to, tail ? text.create(insert.toString() + tail) : insert)
  }
  return text
}

/** The changes that restore `before` from the text these changes produced. */
export function invertChanges(before: Text, changes: Changes): Changes {
  let shift = 0
  let cut: Text | undefined
  return changes.map(({ from, to, insert }) => {
    // Replacing a word everywhere takes the same one out each time, so all of them share it. Longer
    // texts share their chunks with the one before, and are not worth reading.
    if (to - from > NEARBY || cut?.toString() !== before.slice(from, to)) cut = before.cut(from, to)
    const start = from + shift
    shift -= cut.length - insert.length
    return { from: start, to: start + insert.length, insert: cut }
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
  const merged = mergeInverse(steps.at(-1), inverse)
  if (merged) steps[steps.length - 1] = merged
  else steps.push(inverse)
}

/** Every caret has to go on where it was, or else nothing is merged. */
function mergeInverse(previous: Changes | undefined, inverse: Changes): Changes | undefined {
  if (previous?.length !== inverse.length) return undefined
  const merged: Change[] = []
  // How far the carets in front moved this one with the later edit.
  let shift = 0
  for (let index = 0; index < inverse.length; index++) {
    const earlier = previous[index]!
    const later = inverse[index]!
    const { from, to, insert } = later
    const start = earlier.from + shift
    const end = earlier.to + shift
    if (!insert.length && !earlier.insert.length && from === end)
      merged.push({ from: start, to, insert })
    else if (from !== to || start !== end) return undefined
    else if (from === start - insert.length)
      merged.push({ from, to, insert: insert.append(earlier.insert) })
    else if (from === start) merged.push({ from, to, insert: earlier.insert.append(insert) })
    else return undefined
    shift += to - from - insert.length
  }
  return merged
}
