import { expect, it } from 'vite-plus/test'
import { applyChanges } from '../model/changes'
import { Text } from '../text/text'
import { LineLayout, type Block } from './lineLayout'
import { wrapLine } from './wrap'

it('places lines around wrapped, folded and separated ones', () => {
  const layout = new LineLayout(10, 100)
  expect(layout.height).toBe(1000)
  layout.setRows(2, 3)
  layout.fold(5, 4)
  layout.setBlocks([
    { line: 1, isAbove: true, height: 7 },
    { line: 5, isAbove: false, height: 5 }
  ])
  expect([0, 1, 2, 3, 5, 7, 10, 11].map(line => layout.topOf(line))).toEqual([
    0, 17, 27, 57, 77, 77, 92, 102
  ])
  expect(layout.outerTopOf(1)).toBe(10)
  expect(layout.height).toBe(1000 + 7 + 20 - 40 + 5)
  expect([0, 9, 10, 26, 27, 56, 57, 77, 91, 92, 5000].map(y => layout.lineAt(y))).toEqual([
    0, 0, 1, 1, 2, 2, 3, 5, 5, 10, 99
  ])
  expect(layout.moveBy(5, 1)).toBe(10)
  expect(layout.moveBy(10, -2)).toBe(4)
  expect(layout.isHidden(9)).toBe(true)
  layout.reveal(9)
  expect(layout.topOf(6)).toBe(92)
})

it('moves with the lines of the text', () => {
  let seed = 7
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % limit
  }
  for (let round = 0; round < 100; round++) {
    let text = Text.of('ab\n'.repeat(60))
    const layout = new LineLayout(1, text.lines)
    /** The same, one number per line. */
    let rows = Array.from({ length: text.lines }, () => 1)
    const blocks: Block[] = []
    for (let line = random(4); line < 58; line += 1 + random(8))
      if (random(3) === 0) blocks.push({ line, isAbove: random(2) === 0, height: 3 })
    layout.setBlocks(blocks)
    for (let step = 0; step < 12; step++) {
      const line = random(text.lines)
      if (random(3)) {
        const count = 1 + random(3)
        if (!layout.isHidden(line)) {
          layout.setRows(line, count)
          rows[line] = count
        }
      } else if (random(4)) layout.fold(line, 1 + random(6))
      else layout.unfold(line)

      if (random(2)) {
        const from = random(text.length)
        const to = Math.min(text.length, from + random(9))
        const changes = [{ from, to, insert: text.create('x\n'.repeat(random(4))) }]
        const first = text.lineAt(from)
        const last = text.lineAt(to)
        const after = applyChanges(text, changes)
        layout.apply({ before: text, after, changes })
        rows = [
          ...rows.slice(0, first + 1),
          ...Array.from({ length: changes[0]!.insert.lines - 1 }, () => 1),
          ...rows.slice(last + 1)
        ]
        text = after
        expect(layout.isHidden(first)).toBe(false)
      }
      let y = 0
      const spaceOf = (line: number, isAbove: boolean) =>
        blocks.reduce((sum, b) => sum + (b.line === line && b.isAbove === isAbove ? 3 : 0), 0)
      for (let line = 0; line < text.lines; line = layout.moveBy(line, 1)) {
        expect(layout.outerTopOf(line)).toBe(y)
        expect(layout.lineAt(y)).toBe(line)
        y += spaceOf(line, true)
        expect(layout.topOf(line)).toBe(y)
        expect(layout.rowsOf(line)).toBe(rows[line])
        y += rows[line]! + spaceOf(line, false)
      }
      expect(layout.height).toBe(y)
    }
    layout.unfoldAll()
    expect(layout.height).toBe(rows.reduce((sum, count) => sum + count, blocks.length * 3))
  }
})

it('wraps at the end of words', () => {
  const rows = (line: string, columns: number) => {
    const breaks = wrapLine(line, columns, 4) ?? []
    return [0, ...breaks].map((from, index) => line.slice(from, breaks[index] ?? line.length))
  }
  expect(rows('short', 5)).toEqual(['short'])
  expect(rows('one two  three', 7)).toEqual(['one two  ', 'three'])
  expect(rows('abcdefgh ij', 3)).toEqual(['abc', 'def', 'gh ', 'ij'])
  expect(rows('a bcdefgh', 4)).toEqual(['a ', 'bcde', 'fgh'])
  expect(rows('abcd😀😀', 7)).toEqual(['abcd😀', '😀'])
})

it('restores nested folds after resizing without saving wrap measurements', () => {
  const layout = new LineLayout(20, 50)
  layout.setRows(5, 3)
  layout.fold(4, 4)
  layout.fold(1, 12)
  layout.fold(21, 3)
  layout.reset(15)
  expect(layout.hiddenBelow(1)).toBe(12)
  layout.unfold(1)
  expect(layout.hiddenBelow(4)).toBe(4)
  layout.unfold(4)
  expect(layout.rowsOf(5)).toBe(1)
  expect(layout.hiddenBelow(21)).toBe(3)
})

it('reserves ten thousand fixed blocks without mounting any and changes only the missing row', () => {
  const layout = new LineLayout(20, 30000)
  const lines = Int32Array.from({ length: 10000 }, (_, i) => i * 3)
  layout.fixedBlocks(0, 30000, lines, 18)
  expect(layout.height).toBe(780000)
  expect(layout['data'].byteLength).toBeLessThan(281000)
  expect(layout.topOf(15000)).toBe(390018)
  expect(layout.blocks).toHaveLength(0)
  const before = layout.version
  lines[5000] = 15001
  layout.fixedBlocks(0, 30000, lines, 18)
  expect(layout.version - before).toBe(2)
  expect(layout.topOf(15000)).toBe(390000)
  layout.setRows(15000, 3)
  layout.fold(1, 15100)
  expect(layout.isHidden(15001)).toBe(true)
  layout.unfold(1)
  expect(layout.topOf(15001)).toBe(390078)
  layout.fixedBlocks(0, 30000, new Int32Array(), 0)
  expect(layout.height).toBe(600040)
})
