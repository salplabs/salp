import { EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { classHighlighter, highlightTree, tagHighlighter, tags } from '@lezer/highlight'
import { describe, expect, it } from 'vitest'
import { jsonc, languageExtension } from './languageSupport'

function classes(state: EditorState) {
  const tree = ensureSyntaxTree(state, state.doc.length, 1000)!
  const source = state.doc.toString()
  const tokens: Array<[string, string]> = []
  const calls = tagHighlighter([{ tag: tags.function(tags.variableName), class: 'tok-call' }])
  highlightTree(tree, [calls, classHighlighter], (from, to, style) =>
    tokens.push([source.slice(from, to), style])
  )
  return tokens
}

function state(source: string) {
  return EditorState.create({ doc: source, extensions: [jsonc()] })
}

function calls(editor: EditorState) {
  return classes(editor)
    .filter(([, cls]) => cls.includes('tok-call'))
    .map(([text]) => text)
}

describe('embedded transformer syntax highlighting', () => {
  it('colors directives, options, scalar values and paths without an LSP connection', () => {
    for (const language of ['json', 'jsonc'] as const) {
      const editor = EditorState.create({
        doc: '/* docs @import<omit=true, array=concat, count=1.5>("./日本.json") @omit tail */\n{"x": 1}',
        extensions: [languageExtension(language)]
      })
      const tokens = classes(editor)
      for (const expected of [
        ['@import', 'tok-call tok-variableName'],
        ['omit', 'tok-propertyName'],
        ['array', 'tok-propertyName'],
        ['true', 'tok-keyword'],
        ['concat', 'tok-string'],
        ['1.5', 'tok-number'],
        ['"./日本.json"', 'tok-string'],
        ['@omit', 'tok-call tok-variableName'],
        ['"x"', 'tok-propertyName']
      ])
        expect(tokens).toContainEqual(expected)
      expect(tokens.some(([text, cls]) => text.includes('docs') && cls === 'tok-comment')).toBe(
        true
      )
      expect(tokens.some(([text, cls]) => text.includes('tail') && cls === 'tok-comment')).toBe(
        true
      )
    }
  })

  it('leaves later comments and directive-looking JSON strings untouched', () => {
    for (const source of [
      '// docs\n/* @omit */\n{}',
      '/* docs */ /* @omit */ {}',
      '{ /* @omit */ "text": "@import<array=concat>(x)" }',
      '{}\n/* @omit */'
    ])
      expect(calls(state(source))).toEqual([])
  })

  it('handles incomplete directives and quoted delimiters across lines', () => {
    expect(calls(state('/* @im'))).toEqual(['@im'])
    const tokens = classes(
      state(
        '/* @import<array="@fake, < > \\"ok\\"">(\'first\n@also_fake\')\n @extend(./base.json) */\n{}'
      )
    )
    expect(tokens.filter(([, cls]) => cls.includes('tok-call')).map(([text]) => text)).toEqual([
      '@import',
      '@extend'
    ])
    expect(tokens.some(([text, cls]) => text.includes('@fake') && cls === 'tok-string')).toBe(true)
    expect(tokens.some(([text, cls]) => text.includes('@also_fake') && cls === 'tok-string')).toBe(
      true
    )
  })

  it('keeps paths in argument context when options and arguments are on different lines', () => {
    for (const newline of ['\n', '\r\n']) {
      const editor = state(
        `/* @import<array=concat>${newline}("./@omit.json")${newline}@omit */\n{}`
      )
      expect(calls(editor)).toEqual(['@import', '@omit'])
      expect(classes(editor)).toContainEqual(['"./@omit.json"', 'tok-string'])
    }
  })

  it('updates highlighting as the header changes and loses or gains executable status', () => {
    let editor = state('/* @im */\n{}')
    editor = editor.update({
      changes: { from: 6, insert: 'port<array=concat>(./base.json)' }
    }).state
    expect(calls(editor)).toEqual(['@import'])
    editor = editor.update({ changes: { from: 0, insert: '// docs\n' } }).state
    expect(calls(editor)).toEqual([])
    editor = editor.update({ changes: { from: 0, to: 8 } }).state
    expect(calls(editor)).toEqual(['@import'])
  })
})
