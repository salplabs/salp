import { EditorState, Text } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import { bracketScanState, openBrackets } from './bracketScan'

/** Previous prefix scanner, kept as an independent compatibility oracle. */
function prefixScan(text: string): number[] {
  const stack: number[] = []
  let index = 0
  while (index < text.length) {
    const ch = text[index]!
    if (ch === '"') {
      index++
      while (index < text.length && text[index] !== '"' && text[index] !== '\n') {
        index += text[index] === '\\' ? 2 : 1
      }
      index++
      continue
    }
    if (ch === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index)
      index = end === -1 ? text.length : end
      continue
    }
    if (ch === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    if ('{[('.includes(ch)) stack.push(index)
    else if ('}])'.includes(ch) && stack.length) stack.pop()
    index++
  }
  return stack
}

function expectCompatible(doc: Text, positions: readonly number[]) {
  const source = doc.toString()
  for (const position of positions) {
    expect(openBrackets(doc, position), `position ${position}`).toEqual(
      prefixScan(source.slice(0, position))
    )
  }
}

describe('incremental indentation bracket scan', () => {
  it('matches prefix scanning at every partial string/comment delimiter', () => {
    const source = '{("escaped\\"["), // }\n["unfinished {\n/* [\n} */ (\n"continued\\\n[" ] }'
    const doc = Text.of(source.split('\n'))
    const positions = Array.from({ length: doc.length + 1 }, (_, index) => index)
    // Arbitrary query order must not mutate an earlier scan's bracket stack.
    expectCompatible(doc, positions.reverse())
    expectCompatible(doc, positions.reverse())
  })

  it('preserves malformed mixed input across checkpoint boundaries', () => {
    const alphabet = '[](){}"\\/*x\n\n'
    let seed = 12345
    let source = ''
    for (let index = 0; index < 2000; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      source += alphabet[seed % alphabet.length]
    }
    const doc = Text.of(source.split('\n'))
    expect(doc.lines).toBeGreaterThan(128)
    const positions = Array.from({ length: doc.length + 1 }, (_, index) => index)
    expectCompatible(doc, positions)
    expectCompatible(doc, positions.reverse())
  })

  it('carries multiline comment and escaped string state across checkpoints', () => {
    for (const source of [
      '{ /*\n' + '[ignore this }\n'.repeat(160) + '*/ [',
      '{ "continued\\\n' + '[ignore this }\\\n'.repeat(160) + '" [',
      '{\n' + '[ // ignore }\n'.repeat(160) + '}'
    ]) {
      const doc = Text.of(source.split('\n'))
      expectCompatible(doc, [doc.length, doc.line(65).from, doc.line(129).from + 1, doc.length - 1])
    }
  })

  it('invalidates checkpoints after edits, including changes at checkpoint boundaries', () => {
    const initial = EditorState.create({
      doc: '{\n' + '\t["entry"],\n'.repeat(200) + '}',
      extensions: [bracketScanState]
    })
    openBrackets(initial.doc, initial.doc.length)
    const boundary = initial.doc.line(65).from
    const commented = initial.update({ changes: { from: boundary, insert: '/*' } }).state
    expectCompatible(commented.doc, [boundary, boundary + 1, boundary + 2, commented.doc.length])

    const reopened = commented.update({
      changes: [
        { from: boundary, to: boundary + 2 },
        { from: commented.doc.line(130).from, insert: '[' }
      ]
    }).state
    expectCompatible(reopened.doc, [
      reopened.doc.length,
      reopened.doc.line(65).from,
      reopened.doc.line(150).from
    ])
    // Retained undo states keep their own cache even after later queries/edits.
    expectCompatible(initial.doc, [initial.doc.length])
    expectCompatible(commented.doc, [commented.doc.length])
  })

  it('reuses the unchanged prefix without scanning during typing', () => {
    let state = EditorState.create({
      doc: '{\n' + '\t"entry": [1, 2, 3],\n'.repeat(20_000) + '\t[]\n}',
      extensions: [bracketScanState]
    })
    const cursor = state.doc.length - 3
    expect(openBrackets(state.doc, cursor)).toEqual([0, cursor - 1])
    const iterate = vi.spyOn(Text.prototype, 'iterLines')
    try {
      for (let index = 0; index < 10; index++) {
        iterate.mockClear()
        state = state.update({ changes: { from: cursor, insert: ' ' } }).state
        expect(iterate).not.toHaveBeenCalled()
        expect(openBrackets(state.doc, cursor + 1)).toEqual([0, cursor - 1])
        expect(iterate).toHaveBeenCalledTimes(1)
        expect(iterate.mock.calls[0]![0]).toBeGreaterThan(19_936)
      }
    } finally {
      iterate.mockRestore()
    }
  })

  it('rejoins an unchanged suffix and shifts the later openers and line numbers', () => {
    const entry = '\t"entry": [1, 2, 3],\r\n'
    const initial = EditorState.create({
      doc: '{\r\n' + entry.repeat(400) + '\t[\r\n' + entry.repeat(600) + '\t]\r\n}',
      extensions: [EditorState.lineSeparator.of('\r\n'), bracketScanState]
    })
    const cursor = initial.doc.line(990).from
    const openers = openBrackets(initial.doc, cursor)
    expect(openers).toHaveLength(2)

    const iterate = vi.spyOn(Text.prototype, 'iterLines')
    try {
      const edited = initial.update({
        changes: [
          { from: initial.doc.line(2).from, insert: ' // inserted\r\n' },
          { from: initial.doc.line(80).from + 2, to: initial.doc.line(80).from + 3, insert: 'abc' }
        ]
      }).state
      const offset = edited.doc.length - initial.doc.length
      expect(iterate).not.toHaveBeenCalled()
      expect(openBrackets(edited.doc, cursor + offset)).toEqual([0, openers[1]! + offset])
      expect(iterate.mock.calls.map(([line]) => line)).toEqual([1, 962])

      expectCompatible(edited.doc, [
        edited.doc.line(74).from,
        edited.doc.line(405).from,
        edited.doc.length
      ])
      expect(openBrackets(initial.doc, cursor)).toEqual(openers)
    } finally {
      iterate.mockRestore()
    }
  })

  it('defers copying a distant suffix for a lookup near the edit', () => {
    const initial = EditorState.create({
      doc: '{\n' + '  [1, 2, 3],\n'.repeat(20_000) + '}',
      extensions: [bracketScanState]
    })
    const end = initial.doc.length - 1
    expect(openBrackets(initial.doc, end)).toEqual([0])
    const edited = initial.update({ changes: { from: 2, insert: ' ' } }).state

    const iterate = vi.spyOn(Text.prototype, 'iterLines')
    try {
      expect(openBrackets(edited.doc, edited.doc.line(257).from)).toEqual([0])
      expect(iterate).toHaveBeenCalledExactlyOnceWith(1)
      iterate.mockClear()
      expect(openBrackets(edited.doc, end + 1)).toEqual([0])
      expect(iterate.mock.calls[1]![0]).toBeGreaterThan(19_936)
    } finally {
      iterate.mockRestore()
    }
  })

  it('scans the suffix normally when an edit leaves a different pending stack', () => {
    const initial = EditorState.create({
      doc: '{\n' + '  [1, 2, 3],\n'.repeat(500) + '}',
      extensions: [bracketScanState]
    })
    const cursor = initial.doc.length - 1
    expect(openBrackets(initial.doc, cursor)).toEqual([0])

    const edited = initial.update({ changes: { from: 2, insert: '(' } }).state
    const iterate = vi.spyOn(Text.prototype, 'iterLines')
    try {
      expect(openBrackets(edited.doc, cursor + 1)).toEqual([0, 2])
      expect(iterate).toHaveBeenCalledExactlyOnceWith(1)
    } finally {
      iterate.mockRestore()
    }
  })

  it('resumes scanning when shifting a retained stack reaches the work budget', () => {
    const initial = EditorState.create({
      doc: '{\n' + '  [1, 2, 3],\n'.repeat(130) + '[\n'.repeat(5_000),
      extensions: [bracketScanState]
    })
    const openers = openBrackets(initial.doc, initial.doc.length)
    const edited = initial.update({ changes: { from: 2, insert: ' ' } }).state
    expect(openBrackets(edited.doc, edited.doc.length)).toEqual(
      openers.map(position => (position === 0 ? position : position + 1))
    )
  })

  it('handles deep nesting without materializing a stack for every checkpoint', () => {
    const doc = Text.of(Array.from({ length: 20_000 }, () => '['))
    const brackets = openBrackets(doc, doc.length)
    expect(brackets).toHaveLength(20_000)
    expect(brackets[0]).toBe(0)
    expect(brackets.at(-1)).toBe(doc.length - 1)
    expect(openBrackets(doc, doc.line(100).from)).toHaveLength(99)
  })
})
