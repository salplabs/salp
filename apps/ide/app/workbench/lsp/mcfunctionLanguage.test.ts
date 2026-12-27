import { foldable } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { languageExtension, mcfunctionFoldRange } from '../codemirror/languageSupport'

describe('mcfunction editor language support', () => {
  it('folds consecutive comment lines in the gutter', () => {
    const state = EditorState.create({
      doc: '# header\n# details\nsay hello\n',
      extensions: [languageExtension('mcfunction')]
    })
    const first = state.doc.line(1)
    expect(foldable(state, first.from, first.to)).toEqual({
      from: first.to,
      to: state.doc.line(2).to
    })
  })

  it('does not fold a standalone comment', () => {
    const state = EditorState.create({
      doc: '# header\nsay hello\n',
      extensions: [languageExtension('mcfunction')]
    })
    const first = state.doc.line(1)
    expect(mcfunctionFoldRange(state, first.from, first.to)).toBeNull()
  })
})
