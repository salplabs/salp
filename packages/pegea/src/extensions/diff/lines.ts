import { common, type Change, type Changes } from '../../model/changes'
import type { Text } from '../../text/text'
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
  const same = common(old, oldStart, next, newStart, Math.min(oldEnd - oldStart, newEnd - newStart))
  let first = old.lineAt(oldStart + same)
  // A line that only one of them ends here is not the same.
  if (oldStart + same === oldEnd && newStart + same === newEnd) return
  const skipped = first - oldFrom
  first = newFrom + skipped
  oldFrom += skipped
  const end = common(
    old,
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

  const names = new LineNames(oldRest - oldFrom + newRest - first)
  const oldIds = names.read(old, oldFrom, oldRest)
  const newIds = names.read(next, first, newRest)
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
  if (to < text.lines && nextTo < next.lines)
    return {
      from: text.lineStart(from),
      to: text.lineStart(to),
      insert: next.cut(next.lineStart(nextFrom), next.lineStart(nextTo))
    }
  // At the end, the break in front of the lines belongs to them.
  return {
    from: from ? text.lineEnd(from - 1) : 0,
    to: text.length,
    insert: next.cut(nextFrom ? next.lineEnd(nextFrom - 1) : 0, next.length)
  }
}

/** Where a range of lines ends, without the break behind the last one. */
const endOf = (text: Text, line: number) => text.lineEnd(line - 1)

/** Gives the same number to lines with the same text, in a table without any objects. */
class LineNames {
  /** By slot: the number of the line there plus one, or 0. */
  private readonly slots: Int32Array
  private readonly hashes: Int32Array
  /** The first line of each number. */
  private readonly sources: string[] = []
  private readonly starts: Int32Array
  count = 0

  constructor(lines: number) {
    let size = 16
    while (size < lines * 2) size *= 2
    this.slots = new Int32Array(size)
    this.hashes = new Int32Array(lines)
    this.starts = new Int32Array(lines)
  }

  read(text: Text, from: number, to: number): Int32Array {
    const ids = new Int32Array(to - from)
    const source = text.slice(text.lineStart(from), endOf(text, to))
    const sourceId = this.sources.push(source) - 1
    let start = 0
    for (let line = 0; line < ids.length; line++) {
      let hash = 0
      let at = start
      for (let code; at < source.length && (code = source.charCodeAt(at)) !== 10; at++)
        hash = (Math.imul(hash, 31) + code) | 0
      ids[line] = this.name(source, sourceId, start, at - start, hash)
      start = at + 1
    }
    return ids
  }

  private name(source: string, sourceId: number, start: number, length: number, hash: number) {
    const { slots, hashes, starts, sources } = this
    const mask = slots.length - 1
    let slot = Math.imul(hash ^ (hash >>> 15), 0x9e3779b1) >>> 0
    for (slot &= mask; slots[slot]; slot = (slot + 1) & mask) {
      const id = slots[slot]! - 1
      if (hashes[id] !== hash) continue
      const position = starts[id]!
      const other = sources[position >>> 31]!
      const at = position & 0x7fffffff
      if (
        (at + length === other.length || other.charCodeAt(at + length) === 10) &&
        isSame(other, at, source, start, length)
      )
        return id
    }
    const id = this.count++
    slots[slot] = id + 1
    hashes[id] = hash
    // Strings are shorter than 2^31. The high bit selects one of the
    // two inputs. The following newline or end of input proves the length.
    starts[id] = start | (sourceId << 31)
    return id
  }
}

function isSame(a: string, aFrom: number, b: string, bFrom: number, length: number): boolean {
  for (let at = 0; at < length; at++)
    if (a.charCodeAt(aFrom + at) !== b.charCodeAt(bFrom + at)) return false
  return true
}
