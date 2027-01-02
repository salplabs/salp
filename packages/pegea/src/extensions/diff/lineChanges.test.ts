// @vitest-environment jsdom
import { expect, it, vi } from 'vite-plus/test'
import { EditorDocument } from '../../model/document'
import { Text } from '../../text/text'
import { diffLines } from './lines'
import { LineChanges } from './lineChanges'

const all = (changes: LineChanges) =>
  Array.from({ length: changes.length }, (_, index) => changes.at(index))

function create(base: string, text: string) {
  const document = new EditorDocument(text)
  const changes = new LineChanges(document)
  changes.base = Text.of(base)
  const edit = (from: number, to: number, insert: string) =>
    document.edit({ changes: [{ from, to, insert: Text.of(insert) }] })
  return { document, changes, edit }
}

it('tells what happened to a line', () => {
  const { changes } = create('a\nb\nc\nd\ne', 'a\nB\nc\ne\nf')
  expect(all(changes).map(({ kind, from, to }) => [kind, from, to])).toEqual([
    ['modified', 1, 2],
    ['deleted', 3, 3],
    ['added', 4, 5]
  ])
  expect([0, 1, 2, 3, 4].map(line => changes.indexAt(line))).toEqual([-1, 0, -1, 1, 2])
})

it('takes changes back', () => {
  for (const [base, text] of [
    ['a\nb\nc', 'a\nx\ny\nc'],
    ['a\nb\nc', 'a'],
    ['a', 'a\nb\nc'],
    ['a\nb', 'x'],
    ['', 'a\nb'],
    ['a\nb', ''],
    ['b\nc', 'c'],
    ['a\n', 'a']
  ] as const) {
    const { document, changes } = create(base, text)
    while (changes.length) {
      document.edit({ changes: [changes.revert(changes.length - 1)!] })
    }
    expect(document.text.toString()).toBe(base)
  }
  const { changes } = create('a\nb\nc', 'a')
  expect(changes.indexAt(0)).toBe(0)
})

it('describes every edit as well as comparing everything', () => {
  let seed = 5
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % limit
  }
  for (let round = 0; round < 300; round++) {
    const base = Array.from({ length: 30 }, (_, at) => `line ${at}`).join('\n')
    const { document, changes } = create(base, base)
    for (let step = 0; step < 15; step++) {
      const edits: { from: number; to: number; insert: Text }[] = []
      for (let at = 0, count = 1 + random(3); count > 0; count--) {
        const from = at + random(60)
        const to = from + (random(2) ? random(20) : 0)
        if (to > document.text.length) break
        edits.push({ from, to, insert: Text.of(['', 'x', '\n', 'a\nb\n'][random(4)]!) })
        at = to + 1
      }
      document.edit({ changes: edits })
      // Both have to lead to the text, and through about as many lines.
      const rebuilt: string[] = []
      const old = base.split('\n')
      const next = document.text.toString().split('\n')
      let oldAt = 0
      let size = 0
      for (const { oldFrom, oldTo, from, to } of all(changes)) {
        rebuilt.push(...old.slice(oldAt, oldFrom), ...next.slice(from, to))
        oldAt = oldTo
        size += oldTo - oldFrom + to - from
      }
      rebuilt.push(...old.slice(oldAt))
      expect(rebuilt).toEqual(next)
      const full = diffLines(Text.of(base), document.text)
      let fullSize = 0
      for (let at = 0; at < full.length * 4; at += 2)
        fullSize += full.data[at + 1]! - full.data[at]!
      expect(size).toBeLessThanOrEqual(fullSize + 12)
    }
  }
})

it('compares large changes when typing pauses', () => {
  vi.useFakeTimers()
  const make = (from: number) => Array.from({ length: 900 }, (_, at) => `l${from + at}`).join('\n')
  const { changes, edit } = create(make(0), make(1000))
  edit(0, 0, `${make(100)}\n`)
  expect(all(changes)).toHaveLength(1)
  vi.runAllTimers()
  expect(all(changes)).toHaveLength(2)
  vi.useRealTimers()
})

it('only compares the two adjacent lines while typing among 10,000 changes', () => {
  const base = Array.from({ length: 100_000 }, (_, at) => `line ${at}`)
  const text = base.map((line, at) => (at % 10 ? line : `${line}!`)).join('\n')
  const { document, changes, edit } = create(base.join('\n'), text)
  expect(changes.length).toBe(10_000)
  const middle = document.text.lineStart(50_001) + 2
  const baseText = changes.base!
  const starts = vi.spyOn(baseText, 'lineStart')
  const slices = vi.spyOn(baseText, 'slice')
  const comparisons = vi.spyOn(baseText, 'common')
  try {
    for (let count = 0; count < 200; count++) edit(middle, middle, 'x')
    expect(changes.length).toBe(10_000)
    expect(changes.at(5000)).toEqual({
      kind: 'modified',
      oldFrom: 50_000,
      oldTo: 50_002,
      from: 50_000,
      to: 50_002
    })
    expect(starts.mock.calls.length).toBeLessThanOrEqual(200 * 6)
    expect(comparisons.mock.calls.length).toBeLessThanOrEqual(200 * 2)
    expect(slices.mock.calls.length).toBeLessThanOrEqual(200)
    const first = baseText.lineStart(50_000)
    const last = baseText.lineEnd(50_001)
    for (const [from, to] of slices.mock.calls) {
      expect(from).toBeGreaterThanOrEqual(first)
      expect(to).toBeLessThanOrEqual(last)
    }
  } finally {
    starts.mockRestore()
    slices.mockRestore()
    comparisons.mockRestore()
    changes.dispose()
  }
})

it('keeps the ruler stable while typing inside a changed hunk', () => {
  const { changes, edit } = create('a\nb\nc', 'a\nB\nc')
  const before = changes.geometry
  edit(3, 3, 'more')
  expect(changes.geometry).toBe(before)
  edit(3, 3, '\n')
  expect(changes.geometry).toBeGreaterThan(before)
  changes.dispose()
})
