import type { Text } from '../../text/text'
import type { LineChange } from './lineChanges'
import { Names } from './names'
import { FIELDS, Hunks, SequenceDiff } from './sequences'

const WORD = /[\p{L}\p{N}_$]+|\s+|[^]/gu

/** Splits a text into words, spaces and single characters. Returns their numbers. */
function nameWords(names: Names, text: string, starts: Int32Array): Int32Array {
  const ids = new Int32Array(text.length)
  const codes = new Uint16Array(text.length)
  names.add(codes)
  let count = 0
  let at = 0
  WORD.lastIndex = 0
  // Unlike a match, this does not create any objects.
  while (WORD.test(text)) {
    const start = (starts[count] = at)
    let hash = 0
    for (; at < WORD.lastIndex; at++)
      hash = (Math.imul(hash, 31) + (codes[at] = text.charCodeAt(at))) | 0
    ids[count++] = names.name(start, at - start, hash)
  }
  starts[count] = at
  return ids.subarray(0, count)
}

/** Words that differ between two texts, as hunks of positions. Changes close together are one. */
export function diffWords(old: string, next: string): Hunks {
  const hunks = new Hunks()
  if (old === next) return hunks
  const names = new Names(old.length + next.length)
  const oldStarts = new Int32Array(old.length + 1)
  const newStarts = new Int32Array(next.length + 1)
  const oldIds = nameWords(names, old, oldStarts)
  const newIds = nameWords(names, next, newStarts)
  const found = new Hunks()
  const diff = new SequenceDiff(oldIds, newIds, names.count, found)
  diff.compare(0, oldIds.length, 0, newIds.length)
  let oldFrom = -1
  let oldTo = 0
  let newFrom = 0
  let newTo = 0
  for (let at = 0; at < found.length * FIELDS; at += FIELDS) {
    const start = oldStarts[found.data[at]!]!
    // Two marks around a single character are harder to read than one.
    const between = oldFrom < 0 ? '' : old.slice(oldTo, start)
    if (oldFrom < 0 || between.length > 2 || between.includes('\n')) {
      if (oldFrom >= 0) hunks.add(oldFrom, oldTo, newFrom, newTo)
      oldFrom = start
      newFrom = newStarts[found.data[at + 2]!]!
    }
    oldTo = oldStarts[found.data[at + 1]!]!
    newTo = newStarts[found.data[at + 3]!]!
  }
  if (oldFrom >= 0) hunks.add(oldFrom, oldTo, newFrom, newTo)
  return hunks
}

/**
 * The words of an edited line or several that are different, as pairs of positions that count from
 * the start of the change in both texts. Those across lines are left out, because whole lines have
 * their own color. A new text is one change, and has none.
 */
export function changedWords(
  { kind, oldFrom, oldTo, from, to }: LineChange,
  base: Text,
  text: Text,
  longest: number
) {
  const removed: number[] = []
  const added: number[] = []
  if (kind === 'modified' && base.length && text.length) {
    const oldStart = base.lineStart(oldFrom)
    const oldEnd = base.lineEnd(oldTo - 1)
    const start = text.lineStart(from)
    const end = text.lineEnd(to - 1)
    if (Math.max(oldEnd - oldStart, end - start) <= longest) {
      const old = base.slice(oldStart, oldEnd)
      const next = text.slice(start, end)
      const { data, length } = diffWords(old, next)
      for (let at = 0; at < length * FIELDS; at += FIELDS) {
        const [a, b, c, d] = data.subarray(at) as unknown as [number, number, number, number]
        if ((old.slice(a, b) + next.slice(c, d)).includes('\n')) continue
        if (a < b) removed.push(a, b)
        if (c < d) added.push(c, d)
      }
    }
  }
  return { removed, added }
}
