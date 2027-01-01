import type { Change, Changes } from '../../model/changes'
import type { Text } from '../../text/text'
import { Names } from './names'
import { FIELDS, Hunks, SequenceDiff } from './sequences'

/** Compares lines, in ranges of line numbers. Adds hunks of line numbers to `hunks`. */
export function compareLines(
  old: Text,
  oldFrom: number,
  oldTo: number,
  next: Text,
  newFrom: number,
  newTo: number,
  hunks: Hunks
): void {
  if (oldFrom === oldTo || newFrom === newTo) {
    if (oldFrom !== oldTo || newFrom !== newTo) hunks.add(oldFrom, oldTo, newFrom, newTo)
    return
  }
  const oldStart = old.lineStart(oldFrom)
  const newStart = next.lineStart(newFrom)
  const oldEnd = endOf(old, oldTo)
  const newEnd = endOf(next, newTo)
  // The entire comparison on an ordinary key. Differing lengths alone
  // establish the hunk, even for a single line several megabytes long.
  if (oldTo - oldFrom === 1 && newTo - newFrom === 1 && oldEnd - oldStart !== newEnd - newStart)
    return hunks.add(oldFrom, oldTo, newFrom, newTo)
  // Most of a file is the same as before, so that is skipped a chunk at a time.
  const same = old.common(oldStart, next, newStart, Math.min(oldEnd - oldStart, newEnd - newStart))
  let first = old.lineAt(oldStart + same)
  // A line that only one of them ends here is not the same.
  if (oldStart + same === oldEnd && newStart + same === newEnd) return
  const skipped = first - oldFrom
  first = newFrom + skipped
  oldFrom += skipped
  const end = old.common(
    oldEnd,
    next,
    newEnd,
    Math.min(oldEnd - old.lineStart(oldFrom), newEnd - next.lineStart(first)),
    true
  )
  const oldLast = old.lineAt(oldEnd - end)
  const newLast = next.lineAt(newEnd - end)
  // The line in which the end begins is only the same if all of it is.
  const isWhole =
    oldEnd - end === old.lineStart(oldLast) && newEnd - end === next.lineStart(newLast)
  const kept = end ? Math.min(oldTo - oldLast, newTo - newLast) - Number(!isWhole) : 0
  const oldRest = Math.max(oldFrom, oldTo - kept)
  const newRest = Math.max(first, newTo - kept)
  if (
    oldFrom === oldRest ||
    first === newRest ||
    (oldRest - oldFrom === 1 && newRest - first === 1)
  )
    return hunks.add(oldFrom, oldRest, first, newRest)

  const names = new Names(oldRest - oldFrom + newRest - first)
  const oldIds = nameLines(names, old, oldFrom, oldRest)
  const newIds = nameLines(names, next, first, newRest)
  const diff = new SequenceDiff(oldIds, newIds, names.count, hunks, oldFrom, first)
  diff.compare(0, oldIds.length, 0, newIds.length)
}

export function diffLines(old: Text, next: Text): Hunks {
  const hunks = new Hunks()
  if (old !== next) compareLines(old, 0, old.lines, next, 0, next.lines, hunks)
  return hunks
}

/** The changes that turn one text into another, line by line. */
export function changesBetween(text: Text, next: Text): Changes {
  const { data, length } = diffLines(text, next)
  return Array.from({ length }, (_, index) => changeOf(text, next, data, index * FIELDS))
}

/** The change that gives a text the lines of a hunk. */
export function changeOf(text: Text, next: Text, data: Int32Array, at: number): Change {
  const from = data[at]!
  const to = data[at + 1]!
  const nextFrom = data[at + 2]!
  const nextTo = data[at + 3]!
  // The break in front of the lines belongs to them, so a caret at the start of the next line stays.
  if (from && nextFrom)
    return {
      from: endOf(text, from),
      to: endOf(text, to),
      insert: next.cut(endOf(next, nextFrom), endOf(next, nextTo))
    }
  // The first line has none, but the one behind them, unless they are the whole text.
  const isWhole = to === text.lines || nextTo === next.lines
  return {
    from: 0,
    to: isWhole ? text.length : text.lineStart(to),
    insert: next.cut(0, isWhole ? next.length : next.lineStart(nextTo))
  }
}

/** Where a range of lines ends, without the break behind the last one. */
const endOf = (text: Text, line: number) => text.lineEnd(line - 1)

const encoder = new TextEncoder()

/** Numbers for a range of lines, the same for those with the same text. */
function nameLines(names: Names, text: Text, from: number, to: number): Int32Array {
  const ids = new Int32Array(to - from)
  let source = text.slice(text.lineStart(from), endOf(text, to))
  // Halves of characters would all become the same one. Files do not have any, but strings may.
  if ((source as { isWellFormed?: () => boolean }).isWellFormed?.() === false)
    source = source.replace(/\p{Surrogate}/gu, half => `\0${half.charCodeAt(0)}`)
  const bytes = encoder.encode(source)
  const { length } = bytes
  const words = new DataView(bytes.buffer)
  names.add(bytes)
  let start = 0
  for (let line = 0; line < ids.length; line++) {
    let hash = 0
    let at = start
    // Four bytes at a time, until one of them is a newline.
    for (; at + 4 <= length; at += 4) {
      const word = words.getInt32(at, true)
      const zeroed = word ^ 0x0a0a0a0a
      if ((zeroed - 0x01010101) & ~zeroed & 0x80808080) break
      hash = Math.imul(hash ^ word, 0x9e3779b1)
      hash ^= hash >>> 15
    }
    for (let byte; at < length && (byte = bytes[at]!) !== 10; at++)
      hash = Math.imul(hash ^ byte, 0x9e3779b1)
    ids[line] = names.name(start, at - start, hash)
    start = at + 1
  }
  return ids
}
