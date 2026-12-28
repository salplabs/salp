import { expect, it } from 'vite-plus/test'
import { mapPosition, type Change } from '../model/changes'
import { Text } from '../text/text'
import { MarkBuffer, MarkSet } from './markSet'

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
