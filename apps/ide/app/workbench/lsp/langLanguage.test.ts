import { EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { classHighlighter, highlightTree } from '@lezer/highlight'
import { toggleLineComment } from '@codemirror/commands'

import { describe, expect, it } from 'vitest'
import { languageExtension, lspLanguageIdFromPath } from '../codemirror/languageSupport'

describe('Bedrock lang editor language support', () => {
  it('attaches Salp LSP to lang documents', () => {
    expect(lspLanguageIdFromPath('RP/texts/en_US.lang')).toBe('lang')
  })
})

function highlights(source: string) {
  const state = EditorState.create({ doc: source, extensions: [languageExtension('lang')] })
  const tree = ensureSyntaxTree(state, state.doc.length, 1000)!
  const tokens: Array<[string, string]> = []
  highlightTree(tree, classHighlighter, (from, to, style) =>
    tokens.push([source.slice(from, to), style])
  )
  return tokens
}

it('highlights keys, complete values and only tab-delimited inline comments locally', () => {
  expect(
    highlights('demo.key=Hello = #literal\t### Translator\n# Section\ndemo.other=World')
  ).toEqual([
    ['demo.key', 'tok-propertyName'],
    ['=', 'tok-operator'],
    ['Hello = #literal', 'tok-string'],
    ['\t### Translator', 'tok-comment'],
    ['# Section', 'tok-comment'],
    ['demo.other', 'tok-propertyName'],
    ['=', 'tok-operator'],
    ['World', 'tok-string']
  ])
})

it('provides hash comment toggling before the LSP attaches', () => {
  let state = EditorState.create({ doc: 'demo.key=Hello', extensions: [languageExtension('lang')] })
  expect(
    toggleLineComment({
      state,
      dispatch: transaction => {
        state = transaction.state
      }
    })
  ).toBe(true)
  expect(state.doc.toString()).toBe('# demo.key=Hello')
})
