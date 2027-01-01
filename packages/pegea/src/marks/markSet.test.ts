import { expect, it } from 'vite-plus/test'
import { mapPosition, type Change } from '../model/changes'
import { Text } from '../text/text'
import { countBefore, MarkBuffer, MarkSet } from './markSet'

type Mark = [from: number, to: number, value: number]

const random = (seed: number) => (limit: number) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return Math.floor((seed / 2 ** 32) * limit)
}
const setAll = (set: MarkSet, marks: readonly Mark[]) =>
  set.set(
    marks.map(mark => mark[0]),
    marks.map(mark => mark[1]),
    marks.map(mark => mark[2])
  )
function find(set: MarkSet, from: number, to: number): Mark[] {
  const found = new MarkBuffer()
  set.collect(from, to, found)
  return Array.from({ length: found.length }, (_, index) => [
    found.from[index]!,
    found.to[index]!,
    found.value[index]!
  ])
}
const change = (from: number, to: number, insert: string): Change => ({
  from,
  to,
  insert: Text.of(insert)
})

it('moves, grows and drops marks with the text', () => {
  const marks: Mark[] = [
    [2, 5, 1],
    [5, 5, 2],
    [8, 12, 3]
  ]
  const plain = new MarkSet()
  setAll(plain, marks)
  plain.apply([change(5, 5, 'ab')])
  expect(find(plain, 0, 99)).toEqual([
    [2, 5, 1],
    [7, 7, 2],
    [10, 14, 3]
  ])
  const growing = new MarkSet({ grows: true })
  setAll(growing, marks)
  growing.apply([change(5, 5, 'ab')])
  expect(find(growing, 0, 99)[0]).toEqual([2, 7, 1])
  plain.apply([change(6, 14, '')])
  expect(find(plain, 0, 99)).toEqual([[2, 5, 1]])
})

it('maps touching edits across an emptied chunk without notifying listeners', () => {
  for (const grows of [false, true]) {
    const set = new MarkSet({ grows })
    const marks = Array.from({ length: 256 }, (_, i): Mark => [i, Math.min(i + 1, 255), i])
    marks.push([256, 256, 1], [256, 264, 2], [257, 259, 3], [260, 260, 4], [262, 262, 5])
    setAll(set, marks)
    const version = set.version
    let calls = 0
    set.listeners.push(() => calls++)
    set.apply([
      change(0, 0, 'a'),
      change(0, 256, ''),
      change(256, 256, 'bc'),
      change(256, 256, 'd'),
      change(259, 259, 'ef'),
      change(259, 262, 'g')
    ])
    expect(find(set, 0, 20)).toEqual([
      [4, 4, 1],
      [4, 12, 2],
      [5, grows ? 9 : 7, 3],
      [10, 10, 5]
    ])
    expect(set.startOf(0)).toBe(1)
    expect(set.version).toBe(version)
    expect(calls).toBe(0)
  }
})

it('equals mapping every mark on its own through random edits', () => {
  const next = random(3)
  for (const grows of [false, true]) {
    const set = new MarkSet({ grows })
    let length = 20_000
    let expected: Mark[] = Array.from({ length: 1500 }, (_, value): Mark => {
      const from = next(length)
      return [from, Math.min(length, from + (next(20) ? next(12) : next(4000))), value]
    }).sort((a, b) => a[0] - b[0])
    setAll(set, expected)
    for (let round = 0; round < 400; round++) {
      const changes: Change[] = []
      let at = 0
      for (let count = 1 + next(3); count > 0; count--) {
        const from = at + next(Math.max(1, length - at))
        const to = Math.min(length, from + (next(3) ? next(4) : next(300)))
        changes.push(change(from, to, 'x'.repeat(next(5))))
        at = to + 1
        if (at >= length) break
      }
      for (const { from, to, insert } of changes) length += insert.length - (to - from)
      set.apply(changes)
      expected = expected.flatMap(([from, to, value]): Mark[] => {
        const start = mapPosition(from, changes, 1)
        const end = from === to ? start : mapPosition(to, changes, grows ? 1 : -1)
        const isGone =
          from === to ? changes.some(edit => edit.from < from && from < edit.to) : end <= start
        return isGone ? [] : [[start, end, value]]
      })
      const from = next(length)
      const to = from + next(2000)
      expect(find(set, from, to)).toEqual(expected.filter(mark => mark[0] <= to && mark[1] >= from))
      expect(set.length).toBe(expected.length)
    }
  }
})

it('replaces the marks of one part', () => {
  const set = new MarkSet()
  setAll(set, [
    [0, 2, 1],
    [10, 12, 2],
    [20, 22, 3]
  ])
  const found = new MarkBuffer()
  found.push(9, 11, 7)
  found.push(15, 16, 8)
  set.replace(5, 20, found)
  expect(find(set, 0, 99).map(mark => mark[2])).toEqual([1, 7, 8, 3])
  expect(set.nearest(12, 1)?.value).toBe(8)
  expect(set.nearest(15, -1)?.value).toBe(7)
  expect(set.nearest(21, 1)).toBeNull()
})

it('only counts as changed if other marks replace those of a part', () => {
  const set = new MarkSet()
  const replaceWith = (...marks: Mark[]) => {
    const { version } = set
    const found = new MarkBuffer()
    for (const mark of marks) found.push(...mark)
    set.replace(5, 20, found)
    return set.version !== version
  }
  expect(replaceWith()).toBe(false)
  expect(replaceWith([9, 11, 7], [15, 16, 8])).toBe(true)
  expect(replaceWith([9, 11, 7], [15, 16, 8])).toBe(false)
  set.apply([change(12, 12, 'x')])
  expect(replaceWith([9, 11, 7], [16, 17, 8])).toBe(false)
  expect(replaceWith([8, 11, 7], [16, 17, 8])).toBe(true)
  expect(replaceWith([8, 10, 7], [16, 17, 8])).toBe(true)
  expect(replaceWith([8, 10, 7], [16, 17, 9])).toBe(true)
  expect(replaceWith([8, 10, 7], [16, 17, 9], [18, 19, 9])).toBe(true)
  expect(replaceWith([8, 10, 7], [16, 17, 9])).toBe(true)
  expect(replaceWith()).toBe(true)
  expect(replaceWith()).toBe(false)
})

it('equals replacing marks in a list, along with edits', () => {
  const next = random(5)
  const set = new MarkSet()
  let expected: Mark[] = []
  let length = 100_000
  for (let round = 0; round < 600; round++) {
    const from = next(length)
    const to = Math.min(length, from + 1 + next(next(8) ? 200 : 40_000))
    const added = new MarkBuffer()
    const marks: Mark[] = []
    for (let at = from + next(9); at < to; at += 1 + next(60)) marks.push([at, at + next(9), round])
    for (const mark of marks) added.push(...mark)
    set.replace(from, to, added)
    const { version } = set
    set.replace(from, to, added)
    expect(set.version).toBe(version)
    expected = [
      ...expected.filter(mark => mark[0] < from),
      ...marks,
      ...expected.filter(mark => mark[0] >= to)
    ]
    const at = next(length)
    const changes = [change(at, at, 'x'.repeat(next(30)))]
    length += changes[0]!.insert.length
    set.apply(changes)
    expected = expected.map(([start, end, value]) => [
      mapPosition(start, changes, 1),
      end === start ? mapPosition(start, changes, 1) : mapPosition(end, changes, -1),
      value
    ])
    expect(set.length).toBe(expected.length)
    expect(countBefore(set, at)).toBe(expected.filter(mark => mark[0] < at).length)
    if (round % 20 === 0) expect(find(set, 0, length + 99)).toEqual(expected)
  }
})

it('gives empty and sparse overlays storage proportional to their contents', () => {
  const buffer = new MarkBuffer()
  expect(buffer.value.byteLength + buffer.from.byteLength + buffer.to.byteLength).toBe(0)
  const marks = new MarkSet()
  buffer.push(12, 14, 7)
  marks.replace(0, 20, buffer)
  expect(marks.marks.byteLength).toBe(12)
  expect(find(marks, 0, 20)).toEqual([[12, 14, 7]])
  const positions = Int32Array.from({ length: 600 }, (_, i) => i * 2)
  marks.set(positions, positions, undefined, 511)
  expect(find(marks, 1018, 1200)).toEqual([
    [1018, 1018, 509],
    [1020, 1020, 510]
  ])
})
