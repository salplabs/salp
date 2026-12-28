import { expect, it } from 'vite-plus/test'
import { applyChanges, sortChanges } from '../model/changes'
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
  expect(layout.nextLine(5)).toBe(10)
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
  for (let round = 0; round < 300; round++) {
    let text = Text.of('ab\n'.repeat(60))
    const layout = new LineLayout(1, text.lines)
    const blocks: Block[] = []
    for (let line = random(4); line < 58; line += 1 + random(8)) {
      layout.setRows(line, 1 + random(3))
      if (random(3) === 0) layout.fold(line, 1 + random(3))
      if (random(3) === 0) blocks.push({ line, isAbove: random(2) === 0, height: 3 })
    }
    layout.setBlocks(blocks)
    for (let edit = 0; edit < 5; edit++) {
      const from = random(text.length)
      const to = Math.min(text.length, from + random(9))
      const changes = sortChanges([{ from, to, insert: text.create('x\n'.repeat(random(4))) }])
      const after = applyChanges(text, changes)
      layout.apply({ before: text, after, changes })
      text = after
      layout.resize(1, text.lines)
      let y = 0
      for (let line = 0; line < text.lines; line = layout.nextLine(line)) {
        expect(layout.outerTopOf(line)).toBe(y)
        expect(layout.lineAt(y)).toBe(line)
        y = layout.topOf(line) + layout.rowsOf(line)
        for (const block of blocks) if (block.line === line && !block.isAbove) y += block.height
      }
      expect(layout.height).toBe(y)
    }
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
