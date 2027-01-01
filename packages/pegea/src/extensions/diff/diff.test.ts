import { expect, it, vi } from 'vite-plus/test'
import { SLOWER } from '../../testSpeed'
import { Text } from '../../text/text'
import { compareLines, diffLines } from './lines'
import { FIELDS, Hunks, SequenceDiff } from './sequences'
import { diffWords } from './words'

const listed = ({ data, length }: Hunks) =>
  Array.from({ length }, (_, index) => [...data.subarray(index * FIELDS, (index + 1) * FIELDS)])
const lines = (old: string, next: string) => listed(diffLines(Text.of(old), Text.of(next)))

it('finds lines that were added, changed and removed', () => {
  expect(lines('a\nb\nc', 'a\nb\nc')).toEqual([])
  expect(lines('a\nb\nc', 'a\nx\nb\nc')).toEqual([[1, 1, 1, 2]])
  expect(lines('a\nb\nc', 'a\nc')).toEqual([[1, 2, 1, 1]])
  expect(lines('a\nb\nc', 'a\nB\nc')).toEqual([[1, 2, 1, 2]])
  expect(lines('a\nb', 'a')).toEqual([[1, 2, 1, 1]])
  expect(lines('a', 'a\nb')).toEqual([[1, 1, 1, 2]])
  expect(lines('', 'a\nb')).toEqual([[0, 1, 0, 2]])
  expect(lines('ab', 'aab')).toEqual([[0, 1, 0, 1]])
  expect(lines('x\nx\nx', 'x\nx')).toHaveLength(1)
  expect(lines('b\nab', 'b\nb')).toEqual([[1, 2, 1, 2]])
})

it('detects an insertion on a long single line without materializing either line', () => {
  const base = Text.of('a'.repeat(2 << 20))
  const next = base.replace(1000, 1000, base.create('x'))
  const a = vi.spyOn(base, 'slice'),
    b = vi.spyOn(next, 'slice')
  expect(listed(diffLines(base, next))).toEqual([[0, 1, 0, 1]])
  expect(a).not.toHaveBeenCalled()
  expect(b).not.toHaveBeenCalled()
  a.mockRestore()
  b.mockRestore()
})

it('gets from any text to any other', () => {
  let seed = 3
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % limit
  }
  for (let round = 0; round < 3000; round++) {
    const names = 1 + random(12)
    const make = () => Array.from({ length: 1 + random(14) }, () => 'abcdefghijkl'[random(names)]!)
    const old = make()
    let next = make()
    if (round % 2) {
      next = [...old]
      next.splice(random(next.length), random(3), ...make().slice(0, random(4)))
      if (!next.length) next = ['']
    }
    const hunks = lines(old.join('\n'), next.join('\n'))
    const rebuilt: string[] = []
    let oldAt = 0
    let newAt = 0
    for (const [oldFrom, oldTo, newFrom, newTo] of hunks as [number, number, number, number][]) {
      expect(oldFrom - oldAt).toBe(newFrom - newAt)
      expect(oldFrom === oldAt && oldAt > 0).toBe(false)
      expect(oldTo - oldFrom + newTo - newFrom).toBeGreaterThan(0)
      rebuilt.push(...old.slice(oldAt, oldFrom), ...next.slice(newFrom, newTo))
      oldAt = oldTo
      newAt = newTo
    }
    rebuilt.push(...old.slice(oldAt))
    expect(rebuilt).toEqual(next)
  }
})

it('compares only the lines it is asked about', () => {
  const old = Text.of('a\nb\nc\nd\ne')
  const next = Text.of('x\nb\nC\nd\ny')
  const hunks = new Hunks()
  compareLines(old, 1, 4, next, 1, 4, hunks)
  expect(listed(hunks)).toEqual([[2, 3, 2, 3]])
})

it('gives up on texts without anything in common', () => {
  const make = (prefix: string) =>
    Array.from({ length: 4000 }, (_, at) => `${prefix}${at % 1500}`).join('\n')
  expect(lines(make('a'), make('b'))).toEqual([[0, 4000, 0, 4000]])
})

it('is fast for large files', () => {
  const make = (step: number) =>
    Text.of(
      Array.from({ length: 200_000 }, (_, at) => `  "key ${at}": ${at % step ? at : -at},`).join(
        '\n'
      )
    )
  const [old, next] = [make(1000), make(1e9)]
  diffLines(old, next)
  // The best of a few runs, because other programs can only slow it down.
  let time = Infinity
  for (let run = 0; run < 5; run++) {
    const start = performance.now()
    expect(diffLines(old, next).length).toBe(199)
    time = Math.min(time, performance.now() - start)
  }
  console.log(`Compare 200,000 lines: ${time.toFixed(1)} ms`)
  expect(time).toBeLessThan(250 * SLOWER)
})

it('finds the words that changed', () => {
  expect(listed(diffWords('"value": 10,', '"value": 25,'))).toEqual([[9, 11, 9, 11]])
  expect(listed(diffWords('one two', 'one more two'))).toEqual([[4, 4, 4, 9]])
  expect(listed(diffWords('a.b', 'c.d'))).toEqual([[0, 3, 0, 3]])
  expect(listed(diffWords('été 日本 😀!', 'été 日 😁!'))).toEqual([[4, 9, 4, 8]])
})

it('tells halves of characters apart', () => {
  expect(lines('a\n\ud800\nb\nc', 'a\n\ud801\nb\nd')).toEqual([
    [1, 2, 1, 2],
    [3, 4, 3, 4]
  ])
})

function bufferBytes(diff: SequenceDiff) {
  return Object.values(diff).reduce<number>(
    (sum, value) => sum + (ArrayBuffer.isView(value) ? value.byteLength : 0),
    0
  )
}

it('keeps one index per distinct line and distinguishes equal hashes and empty lines', () => {
  const ids = Int32Array.of(0, 1, 1, 2)
  const diff = new SequenceDiff(ids, ids, 3, new Hunks())
  expect(bufferBytes(diff) - 2 * ids.byteLength).toBeLessThanOrEqual(3 * 4)
  // The first lines collide in the hash, as do an empty line and a NUL.
  expect(lines('ldaat\n\nsame\nend', '102d9\n\0\nsame\n!')).toEqual([
    [0, 2, 0, 2],
    [3, 4, 3, 4]
  ])
})

it('keeps repeated matches at the edit limit and gives up one edit later', () => {
  const block = (name: string, count: number) => Array(count).fill(name)
  const old = [...block('a', 256), 'x', 'x'].join('\n')
  const next = ['x', 'x', ...block('b', 256)].join('\n')
  expect(lines(old, next)).toEqual([
    [0, 256, 0, 0],
    [258, 258, 2, 258]
  ])
  expect(lines(old, next + '\nb')).toEqual([[0, 258, 0, 259]])
})

it('preserves tie breaks across disjoint and repeated ranges between anchors', () => {
  expect(
    lines('a\nb\na\nb\nfirst\na\na\nsecond\nb\na\nb', 'b\na\nb\na\nfirst\nb\nb\nsecond\na\nb\na')
  ).toEqual([
    [0, 1, 0, 0],
    [4, 4, 3, 4],
    [5, 7, 5, 7],
    [8, 9, 8, 8],
    [11, 11, 10, 11]
  ])
})

// A small reference for anchor-free ranges. Carry the entire path forward on
// each signed diagonal, without table offsets, storage reuse or backtracking.
function referencePath(old: string, next: string) {
  type Edit = [number, number, number, number]
  type Path = { x: number; y: number; edits: Edit[] }
  let paths = new Map<number, Path>([[0, { x: 0, y: 0, edits: [] }]])
  for (let distance = 1; distance <= old.length + next.length; distance++) {
    const row = new Map<number, Path>()
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const insert = paths.get(diagonal + 1)
      const remove = paths.get(diagonal - 1)
      // Prefer insertion when the two edits reach the same endpoint.
      const add = insert && (!remove || insert.x >= remove.x + 1)
      const from = add ? insert : remove!
      let x = from.x + (add ? 0 : 1)
      let y = from.y + (add ? 1 : 0)
      const edits: Edit[] = [...from.edits, [from.x, x, from.y, y]]
      while (x < old.length && y < next.length && old[x] === next[y]) {
        x++
        y++
      }
      if (x === old.length && y === next.length) return edits
      row.set(diagonal, { x, y, edits })
    }
    paths = row
  }
  throw new Error('No edit path')
}

it('matches fresh edit paths across short ambiguous and disjoint sections', () => {
  // Drop the leading bit to enumerate all nonempty binary strings through length six.
  const inputs = Array.from({ length: 126 }, (_, i) => (i + 2).toString(2).slice(1))
  const old: string[] = []
  const next: string[] = []
  const expected = new Hunks()
  for (const a of inputs)
    for (const b of inputs) {
      // Leave only ranges with no common ends or unique anchors, so the
      // reference never needs the editor's trimming or anchor selection.
      if (a[0] === b[0] || a.at(-1) === b.at(-1)) continue
      if (['0', '1'].some(id => a.split(id).length === 2 && b.split(id).length === 2)) continue
      const anchor = 'section ' + old.length
      old.push(anchor)
      next.push(anchor)
      for (const [x, endX, y, endY] of referencePath(a, b))
        expected.add(old.length + x, old.length + endX, next.length + y, next.length + endY)
      old.push(...a)
      next.push(...b)
    }
  expect(lines(old.join('\n'), next.join('\n'))).toEqual(listed(expected))
})

it('reuses scratch after asymmetric searches at and beyond the work limit', () => {
  // A single shared line occurs twice on the other side. The first occurrence wins.
  const atLimit = ['b', 'x', 'x', ...Array(510).fill('b')]
  const over = [...atLimit, 'b']
  const old = ['x', 'first', ...over, 'second', 'a', 'b', 'a', 'third', ...atLimit]
  const next = [...atLimit, 'first', 'x', 'second', 'b', 'a', 'b', 'third', 'x']
  expect(lines(old.join('\n'), next.join('\n'))).toEqual([
    [0, 0, 0, 1],
    [1, 1, 2, 513],
    [2, 516, 514, 515],
    [517, 518, 516, 516],
    [520, 520, 518, 519],
    [521, 522, 520, 520],
    [523, 1034, 521, 521]
  ])
})

it('needs no search storage for disjoint ranges even when IDs recur across sections', () => {
  const zeros = new Int32Array(300)
  const ones = new Int32Array(300).fill(1)
  const old = Int32Array.of(...zeros, 2, ...ones)
  const next = Int32Array.of(...ones, 2, ...zeros)
  const hunks = new Hunks()
  const diff = new SequenceDiff(old, next, 3, hunks)
  const before = bufferBytes(diff)
  diff.compare(0, old.length, 0, next.length)
  expect(listed(hunks)).toEqual([
    [0, 300, 0, 300],
    [301, 601, 301, 601]
  ])
  expect(bufferBytes(diff)).toBe(before)
})
