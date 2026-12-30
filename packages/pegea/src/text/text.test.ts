import { describe, expect, it } from 'vite-plus/test'
import { json, jsonStateAfter } from '../language/json'
import { forEachPiece } from './pieces'
import { CHUNK_SIZE, Text } from './text'
import { MERGE_SIZE } from './tree'

it('keeps newline tables independent when switching between small and large chunks', () => {
  const sparse = Text.of('first\nsecond')
  const block = '\n'.repeat(CHUNK_SIZE)
  const dense = Text.of(block)
  expect(dense.lines).toBe(CHUNK_SIZE + 1)
  // Copy a long matching prefix, then truncate the next table to the shorter final chunk.
  const changed = block.slice(0, MERGE_SIZE + 1) + 'x' + block.slice(MERGE_SIZE + 2)
  const text = Text.of(block + changed + block.slice(0, MERGE_SIZE))
  expect(text.lineStart(CHUNK_SIZE + MERGE_SIZE + 2)).toBe(CHUNK_SIZE + MERGE_SIZE + 3)
  expect(text.lines).toBe(2 * CHUNK_SIZE + MERGE_SIZE)
  expect(text.lineStart(text.lines - 1)).toBe(text.length)
  expect(dense.lineStart(CHUNK_SIZE)).toBe(CHUNK_SIZE)
  expect(sparse.lineStart(1)).toBe(6)
  expect(Text.of('a\nb').lineStart(1)).toBe(2)
})

it('counts matching newlines when sizing the buffer for a short remaining tail', () => {
  for (const count of [MERGE_SIZE - 1, MERGE_SIZE]) {
    const prefix = '\n'.repeat(count)
    const first = prefix + 'a'.repeat(CHUNK_SIZE - count - 2) + '\n\n'
    const second = prefix + 'b'.repeat(CHUNK_SIZE - count - 1) + '\n'
    const text = Text.of(first + second)
    expect(text.lines).toBe(2 * count + 4)
    expect(text.lineStart(text.lines - 1)).toBe(text.length)
  }
})

/** Deterministic, so a failure can be repeated. */
function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
}

const PIECES = ['a', '\n', '"', '/*', '*/', '//', '\\', '*', '/', '{"key": 1}\n', '\n\n', 'é😀']

function expectSame(text: Text, plain: string, next: (limit: number) => number) {
  expect(text.length).toBe(plain.length)
  const starts = [0]
  for (let at = plain.indexOf('\n'); at !== -1; at = plain.indexOf('\n', at + 1))
    starts.push(at + 1)
  expect(text.lines).toBe(starts.length)
  const line = next(starts.length)
  expect(text.lineStart(line)).toBe(starts[line])
  const position = next(plain.length + 1)
  expect(text.lineAt(position)).toBe(starts.findLastIndex(start => start <= position))
  expect(text.stateAt(position)).toBe(jsonStateAfter(plain.slice(0, position)))
  const to = position + next(plain.length - position + 1)
  expect(text.slice(position, to)).toBe(plain.slice(position, to))
}

describe('Text', () => {
  it('has one empty line when it is empty', () => {
    const text = Text.of('')
    expect([text.lines, text.lineAt(0), text.lineStart(0), text.toString()]).toEqual([1, 0, 0, ''])
    expect(text.line(0)).toEqual({ number: 0, from: 0, to: 0 })
  })

  it('matches a string through random edits', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const next = random(seed)
      // Start across several chunks, so edits cut and join them.
      let plain = '{"key": "value"}, // note\n'.repeat(seed % 3 ? 20 : 4000)
      let text = Text.of(plain, json)
      for (let round = 0; round < 400; round++) {
        const from = next(plain.length + 1)
        const to = Math.min(plain.length, from + (next(4) ? next(6) : next(3000)))
        let insert = ''
        for (let count = next(4); count > 0; count--) insert += PIECES[next(PIECES.length)]
        if (!next(40)) insert = insert.repeat(3000)
        plain = plain.slice(0, from) + insert + plain.slice(to)
        text = text.replace(from, to, text.create(insert))
        expectSame(text, plain, next)
      }
      expect(text.toString()).toBe(plain)
    }
  }, 30_000)

  it('keeps earlier versions and shares cut text', () => {
    const before = Text.of('one\ntwo\nthree')
    const after = before.replace(4, 7, before.cut(8, 13))
    expect(before.toString()).toBe('one\ntwo\nthree')
    expect(after.toString()).toBe('one\nthree\nthree')
  })

  it('does not fragment while typing', () => {
    let text = Text.of('x'.repeat(CHUNK_SIZE * 4))
    for (let index = 0; index < 5000; index++)
      text = text.replace(1000 + index, 1000 + index, text.create('a'))
    expect([...text.chunks()].length).toBeLessThan(24)
  })

  it('rejects positions outside the text', () => {
    expect(() => Text.of('ab').slice(1, 3)).toThrow(RangeError)
    expect(() => Text.of('ab').lineStart(1)).toThrow(RangeError)
  })
})

it('indexes repeated records once, with independent bracket sums on each side of an edit', () => {
  const record = '{"a":1},\n'
  const source = record.repeat(300000)
  let scans = 0
  const text = Text.of(source, {
    ...json,
    scan(part) {
      scans++
      return json.scan!(part)
    }
  })
  expect(scans).toBeLessThanOrEqual(2)
  const line = 123456
  const at = text.lineStart(line)
  expect(at).toBe(line * record.length)
  const changed = text.replace(at, at, text.create('/*'))
  expect(changed.depthAt(at + 3)).toBe(0)
  expect(text.depthAt(at + 1)).toBe(1)
  expect(changed.stateAt(changed.length)).toBe(jsonStateAfter('/*'))
  expect(text.stateAt(text.length)).toBe(0)
})

it('shares break tables across equal-width records but validates interior breaks', () => {
  const block = (letter: string) => (letter.repeat(63) + '\n').repeat(512)
  const part = block('b')
  const text = Text.of(block('a') + part + part.replace('b\nb', '\nbb') + part)
  const root = text['root']!
  if (!('left' in root && 'left' in root.left && 'right' in root.right))
    throw Error('missing chunks')
  const { left, right } = root.left
  if (!('chunk' in left && 'chunk' in right)) throw Error('missing leaves')
  expect(left.chunk.breaks).toBe(right.chunk.breaks)
  expect(text.lineStart(1025)).toBe(CHUNK_SIZE * 2 + 63)
  expect(text.lineStart(1537)).toBe(CHUNK_SIZE * 3 + 64)
})

it('compares in either direction across shared, shifted and independently split leaves', () => {
  const source = '0123456789\n'.repeat(30000)
  const a = Text.of(source)
  const at = CHUNK_SIZE * 5 + 13
  const changed = source.slice(0, at) + '!!' + source.slice(at)
  for (const other of [changed, Text.of(changed), a.replace(at, at, a.create('!!'))]) {
    expect(a.common(0, other, 0, a.length)).toBe(at)
    expect(a.common(a.length, other, other.length, a.length, true)).toBe(a.length - at)
    expect(a.common(at, other, at + 2, a.length - at)).toBe(a.length - at)
    expect(a.common(at, other, at, 12000, true)).toBe(12000)
    expect(a.common(1, other, 1, 0)).toBe(0)
    expect(() => a.common(1, other, 1, 2, true)).toThrow(RangeError)
  }
})

it('shares a live large snapshot only after checking all characters and the lexer', () => {
  const source = 'key: value\n'.repeat(10000)
  const first = Text.of(source, json)
  expect(Text.of(source.slice(0, -1) + '\n', json)).toBe(first)
  const changed = source.slice(0, -1) + '!'
  const second = Text.of(changed, json)
  expect(second.lines).toBe(first.lines - 1)
  expect(second.toString()).toBe(changed)
  expect(Text.of(changed)).not.toBe(second)
})

it('composes typed fragments without scanning the growing leaf again', () => {
  let scanned = 0
  const lexer = {
    ...json,
    scan(part: string) {
      scanned += part.length
      return json.scan!(part)
    }
  }
  const suffix = 'x\n'.repeat(20000)
  let doc = Text.of(suffix, lexer)
  const source = '/*' + 'x'.repeat(500) + '*/\n/'
  doc = doc.replace(0, 0, doc.create(source[0]!))
  scanned = 0
  for (let i = 1; i < source.length; i++) {
    doc = doc.replace(i, i, doc.create(source[i]!))
    expect(doc.stateAt(doc.length)).toBe(i < 503 ? jsonStateAfter('/*') : 0)
  }
  expect(scanned).toBe(source.length - 1)
  expect(doc.toString()).toBe(source + suffix)
  expect(doc.lines).toBe(20002)
})

it('rebinds summaries to a replacement source and scans only changed chunks', () => {
  const source = '{"a":1},\n'.repeat(50000)
  let scanned = 0
  const lexer = {
    ...json,
    scan(part: string) {
      scanned += part.length
      return json.scan!(part)
    }
  }
  const original = Text.of(source, lexer)
  original.readBrackets(100)
  const at = original.lineStart(12000)
  const next = source.slice(0, at) + '/*\n' + source.slice(at + 3)
  scanned = 0
  const replacement = Text.of(next, lexer)
  expect(scanned).toBeLessThanOrEqual(CHUNK_SIZE)
  expect(replacement.lines).toBe(original.lines + 1)
  expect(replacement.stateAt(next.length)).toBe(jsonStateAfter(next))
  expect(replacement.depthAt(next.length)).toBe(0)
  expect(original.toString()).toBe(source)
  expect(replacement.replace(0, 1, replacement.create('x')).toString()).toBe('x' + next.slice(1))
})

it('keeps adjacent chunk sharing when unrelated sources have the same size', () => {
  let scanned = 0
  const lexer = {
    ...json,
    scan(part: string) {
      scanned += part.length
      return json.scan!(part)
    }
  }
  const length = CHUNK_SIZE * 10
  const original = Text.of('z'.repeat(length), lexer)
  scanned = 0
  const next = Text.of('x'.repeat(length), lexer)
  expect(scanned).toBe(CHUNK_SIZE)
  expect(next.length).toBe(original.length)
})

it('visits edited pieces at their document offsets without losing split leaves', () => {
  const text = Text.of('a'.repeat(CHUNK_SIZE * 3))
  for (const changed of [text, text.replace(1200, 1300, text.create('inserted')), Text.of('')]) {
    let joined = ''
    forEachPiece(changed, (piece, offset) => {
      expect(offset).toBe(joined.length)
      joined += piece
    })
    expect(joined).toBe(changed.toString())
  }
})
