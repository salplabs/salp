import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { classHighlighter, highlightTree, tagHighlighter, tags } from '@lezer/highlight'
import { molang } from './molangLanguage'

function classes(source: string) {
  const state = EditorState.create({ doc: source, extensions: [molang()] })
  const tree = ensureSyntaxTree(state, state.doc.length, 1000)!
  const tokens: Array<[string, string]> = []
  // classHighlighter has no class for calls; add one so they are distinguishable.
  const calls = tagHighlighter([{ tag: tags.function(tags.variableName), class: 'tok-call' }])
  highlightTree(tree, [calls, classHighlighter], (from, to, style) =>
    tokens.push([source.slice(from, to), style])
  )
  return tokens
}

describe('Molang highlighting', () => {
  it('highlights namespaces, members, calls, numbers, strings and keywords', () => {
    expect(classes("v.size = math.sin(q.anim_time * 90) + 1.5; return 'done';")).toEqual([
      ['v', 'tok-namespace'],
      ['.', 'tok-punctuation'],
      ['size', 'tok-propertyName'],
      ['=', 'tok-operator'],
      ['math', 'tok-namespace'],
      ['.', 'tok-punctuation'],
      ['sin', 'tok-call tok-variableName'],
      ['(', 'tok-punctuation'],
      ['q', 'tok-namespace'],
      ['.', 'tok-punctuation'],
      ['anim_time', 'tok-propertyName'],
      ['*', 'tok-operator'],
      ['90', 'tok-number'],
      [')', 'tok-punctuation'],
      ['+', 'tok-operator'],
      ['1.5', 'tok-number'],
      [';', 'tok-punctuation'],
      ['return', 'tok-keyword'],
      ["'done'", 'tok-string'],
      [';', 'tok-punctuation']
    ])
  })
})
