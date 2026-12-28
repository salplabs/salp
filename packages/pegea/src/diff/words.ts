import { FIELDS, Hunks, SequenceDiff } from './sequences'

const WORD = /[\p{L}\p{N}_$]+|\s+|[^]/gu

/**
 * Words that differ between two texts, as hunks of positions. Changes close together are one.
 * Of texts above `longest`, only the lines are worth comparing.
 */
export function diffWords(old: string, next: string, longest = 20_000): Hunks {
  const hunks = new Hunks()
  if (old === next || old.length > longest || next.length > longest) return hunks
  const names = new Map<string, number>()
  const oldStarts: number[] = []
  const newStarts: number[] = []
  const read = (text: string, starts: number[]) => {
    const ids: number[] = []
    for (const { 0: word, index } of text.matchAll(WORD)) {
      let id = names.get(word)
      if (id === undefined) names.set(word, (id = names.size))
      ids.push(id)
      starts.push(index)
    }
    starts.push(text.length)
    return Int32Array.from(ids)
  }
  const oldIds = read(old, oldStarts)
  const newIds = read(next, newStarts)
  const found = new Hunks()
  const diff = new SequenceDiff(oldIds, newIds, names.size, found)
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
 * The words of changed lines that are different, as pairs of positions in both. Those across lines
 * are left out, because whole lines have their own color.
 */
export function changedWords(old: string, next: string, longest?: number) {
  const removed: number[] = []
  const added: number[] = []
  const { data, length } = diffWords(old, next, longest)
  for (let at = 0; at < length * FIELDS; at += FIELDS) {
    const [oldFrom, oldTo, newFrom, newTo] = data.subarray(at) as unknown as number[]
    if (old.slice(oldFrom, oldTo).includes('\n') || next.slice(newFrom, newTo).includes('\n'))
      continue
    if (oldFrom! < oldTo!) removed.push(oldFrom!, oldTo!)
    if (newFrom! < newTo!) added.push(newFrom!, newTo!)
  }
  return { removed, added }
}
