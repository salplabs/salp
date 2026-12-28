import { expect, it } from 'vite-plus/test'
import { javascript } from '../language/javascript'
import { json } from '../language/json'
import { BracketList } from './reading'
import { Text } from './text'

it.each([json, javascript])(
  'finds pairs through random edits, ignoring strings and comments',
  language => {
    let seed = 3
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed >>> 8) % limit
    }
    const pieces = [
      '{',
      '}',
      '[',
      ']',
      '"',
      '/*',
      '*/',
      '\n',
      'a',
      '{"b": [1, 2]}',
      '// {\n',
      '`',
      'é€😀',
      '${'
    ]
    let text = Text.of('', language)
    for (let round = 0; round < 1000; round++) {
      const from = next(text.length + 1)
      const to = Math.min(text.length, from + next(4))
      const insert = pieces[next(pieces.length)]!.repeat(next(9) ? 1 : 3000)
      text = text.replace(from, to, text.create(insert))
      if (text.length > 80_000) text = text.cut(0, 20_000)
      expect(text.readBrackets(Infinity)).toBe(true)

      const source = text.toString()
      const found = new BracketList()
      language.findBrackets!(source, 0, source.length, 0, found)
      const all = [...found.data.subarray(0, found.count)]
      const position = next(text.length + 1)
      let depth = 0
      const open: number[] = []
      for (const bracket of all) {
        if (bracket >> 1 >= position) break
        depth += bracket & 1 ? -1 : 1
        if (bracket & 1) open.pop()
        else open.push(bracket >> 1)
      }
      expect(text.stateAt(position)).toBe(language.advance(source, 0, position, 0))
      expect(text.depthAt(position)).toBe(depth)
      expect(text.openerBefore(position)).toBe(open.at(-1) ?? -1)
      let inside = 0
      const closer = all.find(
        bracket => bracket >> 1 >= position && (inside += bracket & 1 ? -1 : 1) < 0
      )
      expect(text.closerAfter(position)).toBe(closer === undefined ? -1 : closer >> 1)
    }
  }
)
