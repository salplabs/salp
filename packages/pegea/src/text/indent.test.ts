import { expect, it } from 'vite-plus/test'
import { LineReader } from './indent'
import { Text } from './text'

it('reads how lines start, wherever the text was cut', () => {
  let seed = 7
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % limit
  }
  const pieces = ['\n', '\n', ' ', '  ', '\t', '\u00a0', 'a', '# b', '#', ' '.repeat(300)]
  for (let round = 0; round < 200; round++) {
    let text = Text.of('')
    for (let edit = 0; edit < 40; edit++) {
      const at = next(text.length + 1)
      const insert = pieces[next(pieces.length)]!.repeat(next(9) ? 1 : 1500)
      text = text.replace(at, Math.min(text.length, at + next(3)), text.create(insert))
    }
    const lines = text.toString().split('\n')
    const indents = lines.map(line => line.slice(0, 256).search(/\S/))
    const reader = new LineReader(text)
    for (let count = 0; count < 200; count++) {
      const line = next(lines.length)
      expect(reader.indentOf(line)).toBe(indents[line])
      expect(reader.startsWith(line, '# b')).toBe(
        indents[line]! >= 0 && lines[line]!.startsWith('# b', indents[line])
      )
      const outer = indents.findLastIndex(
        (indent, at) => at < line && indent >= 0 && indent < indents[line]!
      )
      expect(reader.around(line, Infinity)).toBe(outer)
      const ends = indents.findIndex(
        (indent, at) => at > line && indent >= 0 && indent <= indents[line]!
      )
      const inside = indents.slice(line, ends < 0 ? undefined : ends)
      expect(reader.below(line, Infinity)).toBe(
        indents[line]! < 0 ? 0 : inside.findLastIndex(indent => indent >= 0)
      )
    }
    expect(reader.indentOf(-1)).toBe(-1)
    expect(reader.indentOf(lines.length)).toBe(-1)
  }
})

it('counts the comments below the first one', () => {
  const reader = new LineReader(Text.of('# a\n  # b\n# c\n\n# d\ne'))
  expect([0, 1, 2, 3, 4, 5].map(line => reader.commentsBelow(line, '#'))).toEqual([
    2, 0, 0, 0, 0, 0
  ])
})
