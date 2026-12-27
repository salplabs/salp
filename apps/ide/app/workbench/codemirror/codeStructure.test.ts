import { EditorState, Text } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { detectIndentStep, indentationScopes } from './codeStructure'

const doc = (lines: string[]) => Text.of(lines)

describe('detectIndentStep', () => {
  it('reads the most common step between neighbouring lines', () => {
    expect(detectIndentStep(doc(['{', '  "a": {', '    "b": 1', '  }', '}']), 4)).toBe(2)
    expect(detectIndentStep(doc(['{', '    "a": 1', '}']), 2)).toBe(4)
  })

  it('ignores one-column alignment such as block comment stars', () => {
    const lines = ['/**', ' * a', ' * b', ' */', 'class A {', '  m() {', '    x', '  }', '}']
    expect(detectIndentStep(doc(lines), 4)).toBe(2)
  })

  it('uses the tab size for tab-indented and unindented text', () => {
    expect(detectIndentStep(doc(['{', '\t"a": 1', '}']), 3)).toBe(3)
    expect(detectIndentStep(doc(['say hi', 'say bye']), 4)).toBe(4)
  })
})

describe('indentationScopes', () => {
  const state = EditorState.create({
    doc: ['a:', '  b:', '    c', '', '    d', '  e', 'f'].join('\n')
  })

  it('returns the enclosing headers outermost first with their closing lines', () => {
    expect(indentationScopes(state, 5)).toEqual([
      { line: 1, endLine: 7, level: 0 },
      { line: 2, endLine: 6, level: 1 }
    ])
  })

  it('limits to the innermost header on request', () => {
    expect(indentationScopes(state, 3, true)).toEqual([{ line: 2, endLine: 6, level: 1 }])
  })

  it('runs a block to the end of the document when nothing closes it', () => {
    const open = EditorState.create({ doc: 'a:\n  b\n  c' })
    expect(indentationScopes(open, 3)).toEqual([{ line: 1, endLine: 4, level: 0 }])
  })

  it('has no scopes at the top level', () => {
    expect(indentationScopes(state, 7)).toEqual([])
  })
})
