import { expect, it } from 'vite-plus/test'
import { json } from '../language/json'
import { Text } from './text'

const find = json.findBrackets!

it('finds pairs through random edits, ignoring strings and comments', () => {
  let seed = 3
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % limit
  }
  const pieces = ['{', '}', '[', ']', '"', '/*', '*/', '\n', 'a', '{"b": [1, 2]}', '// {\n']
  let text = Text.of('', json.scan)
  for (let round = 0; round < 1500; round++) {
    const from = next(text.length + 1)
    const to = Math.min(text.length, from + next(4))
    const insert = pieces[next(pieces.length)]!.repeat(next(9) ? 1 : 600)
    text = text.replace(from, to, text.create(insert))
    if (text.length > 20_000) text = text.cut(0, 5000)
    expect(text.readBrackets(find, Infinity)).toBe(true)

    const source = text.toString()
    const found = new Uint16Array(source.length)
    const all = [...found.subarray(0, find(source, 0, source.length, 0, found))]
    const position = next(text.length + 1)
    let depth = 0
    const open: number[] = []
    for (const bracket of all) {
      if (bracket >> 1 >= position) break
      depth += bracket & 1 ? -1 : 1
      if (bracket & 1) open.pop()
      else open.push(bracket >> 1)
    }
    expect(text.depthAt(position, find)).toBe(depth)
    expect(text.openerBefore(position, find)).toBe(open.at(-1) ?? -1)
    let inside = 0
    const closer = all.find(
      bracket => bracket >> 1 >= position && (inside += bracket & 1 ? -1 : 1) < 0
    )
    expect(text.closerAfter(position, find)).toBe(closer === undefined ? -1 : closer >> 1)
  }
})
