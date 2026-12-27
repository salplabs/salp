import { describe, expect, it } from 'vitest'
import { Text, EditorState } from '@codemirror/state'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { editorThemeExtension } from '../codemirror/editorTheme'
import {
  absoluteSemanticTokensFrom,
  applySemanticTokenEdits,
  buildDecorations,
  decodeAbsoluteSemanticTokens,
  emptyAbsoluteSemanticTokens,
  materializeAbsoluteSemanticTokens,
  mergeRangeIntoCache,
  SemanticTokenRangeCache
} from './lspSemanticHighlighting'

describe('decodeAbsoluteSemanticTokens', () => {
  it('expands packed data into SoA columns without intermediate objects', () => {
    const tokens = decodeAbsoluteSemanticTokens([0, 2, 4, 6, 0, 1, 0, 3, 0, 0])
    expect(tokens.length).toBe(2)
    expect(Array.from(tokens.lines.subarray(0, 2))).toEqual([0, 1])
    expect(Array.from(tokens.starts.subarray(0, 2))).toEqual([2, 0])
    expect(Array.from(tokens.lengths.subarray(0, 2))).toEqual([4, 3])
    expect(Array.from(tokens.types.subarray(0, 2))).toEqual([6, 0])
    expect(Array.from(tokens.modifiers.subarray(0, 2))).toEqual([0, 0])
  })
})

describe('mergeRangeIntoCache', () => {
  it('replaces overlapping line spans', () => {
    const cache = absoluteSemanticTokensFrom([
      { line: 0, start: 0, length: 3, tokenType: 0, modifiers: 0 },
      { line: 5, start: 0, length: 2, tokenType: 6, modifiers: 0 }
    ])
    const fetched = absoluteSemanticTokensFrom([
      { line: 1, start: 2, length: 4, tokenType: 3, modifiers: 0 }
    ])
    const merged = mergeRangeIntoCache(cache, fetched, {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 20 }
    })
    expect(materializeAbsoluteSemanticTokens(merged)).toEqual([
      { line: 0, start: 0, length: 3, tokenType: 0, modifiers: 0 },
      { line: 1, start: 2, length: 4, tokenType: 3, modifiers: 0 },
      { line: 5, start: 0, length: 2, tokenType: 6, modifiers: 0 }
    ])
  })
})

describe('applySemanticTokenEdits', () => {
  it('applies multiple edits against the previous result without shifting later offsets', () => {
    expect(
      applySemanticTokenEdits(
        [0, 1, 2, 3, 4, 5],
        [
          { start: 1, deleteCount: 1, data: [10, 11] },
          { start: 4, deleteCount: 1, data: [40] }
        ]
      )
    ).toEqual([0, 10, 11, 2, 3, 40, 5])
  })

  it('replaces a changed token suffix', () => {
    const data = [0, 0, 4, 0, 0, 0, 5, 3, 0, 0]
    const edits = [{ start: 5, deleteCount: 5, data: [0, 8, 2, 0, 0] }]
    expect(applySemanticTokenEdits(data, edits)).toEqual([0, 0, 4, 0, 0, 0, 8, 2, 0, 0])
  })

  it('handles unordered edits, pure deletions, pure insertions, and empty edit lists', () => {
    const data = [1, 2, 3, 4, 5, 6]
    const unchanged = applySemanticTokenEdits(data, [])
    expect(unchanged).toEqual(data)
    expect(unchanged).not.toBe(data)

    expect(
      applySemanticTokenEdits(data, [
        { start: 6, deleteCount: 0, data: [7, 8] },
        { start: 2, deleteCount: 2 },
        { start: 0, deleteCount: 0, data: [0] }
      ])
    ).toEqual([0, 1, 2, 5, 6, 7, 8])
  })

  it('applies large delta edits (>100k elements) linearly without stack overflow', () => {
    const baseLength = 120_000
    const insertLength = 150_000
    const data = Array.from({ length: baseLength }, (_, index) => index)
    const inserted = Array.from({ length: insertLength }, (_, index) => 1_000_000 + index)
    const result = applySemanticTokenEdits(data, [
      { start: 100_000, deleteCount: 10_000, data: [42, 43] },
      { start: 10_000, deleteCount: 5_000, data: inserted }
    ])
    expect(result.length).toBe(baseLength - 5_000 + insertLength - 10_000 + 2)
    expect(result[0]).toBe(0)
    expect(result[9_999]).toBe(9_999)
    expect(result[10_000]).toBe(1_000_000)
    expect(result[10_000 + insertLength - 1]).toBe(1_000_000 + insertLength - 1)
    expect(result[10_000 + insertLength]).toBe(15_000)
    const secondEditOut = 10_000 + insertLength + (100_000 - 15_000)
    expect(result[secondEditOut]).toBe(42)
    expect(result[secondEditOut + 1]).toBe(43)
    expect(result[secondEditOut + 2]).toBe(110_000)
    expect(result[result.length - 1]).toBe(baseLength - 1)
  })
})

describe('buildDecorations', () => {
  it('discards tokens outside their source line instead of highlighting unrelated text', () => {
    const state = EditorState.create({
      doc: 'one\ntwo',
      extensions: [syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
    })
    const decorations = buildDecorations(
      absoluteSemanticTokensFrom([
        { line: 10, start: 0, length: 2, tokenType: 0, modifiers: 0 },
        { line: 0, start: 2, length: 4, tokenType: 0, modifiers: 0 },
        { line: -1, start: 0, length: 2, tokenType: 0, modifiers: 0 }
      ]),
      state.doc,
      state
    )
    expect(decorations.size).toBe(0)
  })

  it('uses the server legend instead of fixed numeric token indices', () => {
    const doc = Text.of(['return'])
    const state = EditorState.create({
      doc,
      extensions: [syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
    })
    const decorations = buildDecorations(
      absoluteSemanticTokensFrom([{ line: 0, start: 0, length: 6, tokenType: 1, modifiers: 0 }]),
      doc,
      state,
      { tokenTypes: ['unknown-custom-token', 'keyword'], tokenModifiers: [] }
    )
    expect(decorations.size).toBe(1)
  })

  it('sorts unordered tokens before building ranges', () => {
    const doc = Text.of(['return one', 'return two'])
    const state = EditorState.create({
      doc,
      extensions: [syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
    })
    const decorations = buildDecorations(
      absoluteSemanticTokensFrom([
        { line: 1, start: 0, length: 6, tokenType: 0, modifiers: 0 },
        { line: 0, start: 7, length: 3, tokenType: 0, modifiers: 0 },
        { line: 0, start: 0, length: 6, tokenType: 0, modifiers: 0 }
      ]),
      doc,
      state
    )
    const ranges: [number, number][] = []
    decorations.between(0, doc.length, (from, to) => {
      ranges.push([from, to])
    })
    expect(ranges).toEqual([
      [0, 6],
      [7, 10],
      [11, 17]
    ])
  })

  it('ignores server token type names that collide with Object.prototype members', () => {
    const doc = Text.of(['return'])
    const state = EditorState.create({
      doc,
      extensions: [syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
    })
    const decorations = buildDecorations(
      absoluteSemanticTokensFrom([
        { line: 0, start: 0, length: 2, tokenType: 0, modifiers: 1 },
        { line: 0, start: 2, length: 2, tokenType: 1, modifiers: 0 },
        { line: 0, start: 4, length: 2, tokenType: 2, modifiers: 0 }
      ]),
      doc,
      state,
      { tokenTypes: ['constructor', 'toString', '__proto__'], tokenModifiers: ['declaration'] }
    )
    expect(decorations.size).toBe(0)
  })

  it('maps positions across short steps, long jumps, backward jumps and empty lines', () => {
    const lines = Array.from({ length: 300 }, (_, line) => (line % 7 === 3 ? '' : `return ${line}`))
    const doc = Text.of(lines)
    const state = EditorState.create({
      doc,
      extensions: [syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
    })
    // Forward by one, small gaps, a jump past the sequential window, then a
    // backward jump that falls back to the unordered path.
    const visit = [0, 1, 2, 4, 9, 40, 41, 200, 299, 5, 120]
    const tokens = visit.map(line => ({ line, start: 0, length: 6, tokenType: 0, modifiers: 0 }))
    const decorations = buildDecorations(absoluteSemanticTokensFrom(tokens), doc, state)
    const ranges: [number, number][] = []
    decorations.between(0, doc.length, (from, to) => {
      ranges.push([from, to])
    })
    const expected = visit
      .filter(line => lines[line] !== '')
      .sort((left, right) => left - right)
      .map(line => {
        const from = doc.line(line + 1).from
        return [from, from + 6] as [number, number]
      })
    expect(ranges).toEqual(expected)
  })

  it('regenerates semantic classes for each editor theme', () => {
    const doc = Text.of(['return math.sin(1)'])
    const semanticToken = absoluteSemanticTokensFrom([
      { line: 0, start: 0, length: 6, tokenType: 0, modifiers: 0 }
    ])
    const classesFor = (mode: 'light' | 'dark') => {
      const state = EditorState.create({
        doc,
        extensions: [editorThemeExtension(mode)]
      })
      const decorations = buildDecorations(semanticToken, doc, state)
      let className: string | undefined
      decorations.between(0, doc.length, (_from, _to, decoration) => {
        className = decoration.spec.class
      })
      return className
    }

    expect(classesFor('light')).toBeTruthy()
    expect(classesFor('light')).not.toBe(classesFor('dark'))
  })
})

describe('SemanticTokenRangeCache', () => {
  const range = (start: number, end: number) => ({
    start: { line: start, character: 0 },
    end: { line: end, character: 20 }
  })
  const token = (line: number) => ({ line, start: 0, length: 3, tokenType: 0, modifiers: 0 })

  it('retains nearby coverage, including empty results, without inventing coverage across gaps', () => {
    const cache = new SemanticTokenRangeCache()
    cache.merge(emptyAbsoluteSemanticTokens(), range(10, 20))
    cache.merge(absoluteSemanticTokensFrom([token(25)]), range(25, 40))
    expect(cache.covers(range(10, 20))).toBe(true)
    expect(cache.covers(range(25, 30))).toBe(true)
    expect(cache.covers(range(20, 25))).toBe(false)
    cache.merge(emptyAbsoluteSemanticTokens(), range(21, 40))
    expect(cache.covers(range(10, 40))).toBe(true)
  })

  it('bounds tokens and coverage around the latest request and clears them on edits', () => {
    const cache = new SemanticTokenRangeCache()
    for (let line = 0; line < 100_000; line += 10) {
      cache.merge(
        absoluteSemanticTokensFrom(Array.from({ length: 10 }, (_, offset) => token(line + offset))),
        range(line, line + 9)
      )
      expect(cache.tokens.length).toBeLessThanOrEqual(30)
    }
    expect(cache.covers(range(0, 9))).toBe(false)
    expect(cache.covers(range(99_990, 99_999))).toBe(true)
    cache.clear()
    expect(cache.tokens.length).toBe(0)
    expect(cache.covers(range(99_990, 99_999))).toBe(false)
  })

  it('replaces overlapping tokens while preserving sorted nearby spans', () => {
    const cache = new SemanticTokenRangeCache()
    cache.merge(absoluteSemanticTokensFrom([token(10), token(11)]), range(10, 19))
    cache.merge(absoluteSemanticTokensFrom([token(15)]), range(11, 20))
    expect(materializeAbsoluteSemanticTokens(cache.tokens)).toEqual([token(10), token(15)])
  })
})
