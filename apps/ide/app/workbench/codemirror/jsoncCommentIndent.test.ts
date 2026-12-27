// @vitest-environment jsdom

import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView, runScopeHandlers } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'
import { salpEditorSetup } from './editorSetup'
import { jsoncCommentNewline } from './jsoncCommentIndent'
import { languageExtension, type EditorLanguage } from './languageSupport'

const views: EditorView[] = []
afterEach(() => views.splice(0).forEach(view => view.destroy()))

function editor(source: string, language: EditorLanguage = 'jsonc', lineBreak = '\n') {
  const cursor = source.indexOf('|')
  const view = new EditorView({
    state: EditorState.create({
      doc: source.replace('|', ''),
      selection: EditorSelection.cursor(cursor),
      extensions: [
        salpEditorSetup(),
        languageExtension(language),
        EditorState.lineSeparator.of(lineBreak)
      ]
    })
  })
  views.push(view)
  return view
}

function enter(view: EditorView) {
  expect(runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Enter' }), 'editor')).toBe(
    true
  )
}

function expectSource(view: EditorView, source: string) {
  expect(view.state.doc.toString()).toBe(source.replace('|', ''))
  expect(view.state.selection.main.head).toBe(source.indexOf('|'))
}

describe('JSONC comment Enter', () => {
  it.each(['json', 'jsonc'] as const)(
    'closes and continues documentation comments in %s',
    language => {
      const view = editor('/**|', language)
      enter(view)
      expectSource(view, '/**\n * |\n */')

      view.dispatch(view.state.replaceSelection('Description'))
      enter(view)
      expectSource(view, '/**\n * Description\n * |\n */')
    }
  )

  it.each([
    ['/*|', '/*\n * |\n */'],
    ['{\n\t/**|\n}', '{\n\t/**\n\t * |\n\t */\n}'],
    ['{\n  /** Description|\n}', '{\n  /** Description\n   * |\n   */\n}'],
    ['{ "value": /*| 1 }', '{ "value": /*\n * |1 }'],
    ['/**| */', '/**\n * |\n */'],
    [
      '/* @import<array=concat>(./base.json)| */',
      '/* @import<array=concat>(./base.json)\n * |\n */'
    ],
    ['/** text|   */', '/** text\n * |\n */'],
    ['/**|\n */', '/**\n * |\n */'],
    ['/**\n * first|\n */', '/**\n * first\n * |\n */'],
    ['/**\n * first| second\n */', '/**\n * first\n * |second\n */'],
    ['/*\n\t* text| */', '/*\n\t* text\n\t* |\n\t*/'],
    ['/*\nplain text|\n*/', '/*\nplain text\n * |\n*/'],
    ['/**\n * text|', '/**\n * text\n * |']
  ])('handles block comment editing at %j', (before, after) => {
    const view = editor(before)
    enter(view)
    expectSource(view, after)
  })

  it.each([
    ['"/**|"', 'jsonc'],
    ['"line one\n/**|\nline three"', 'jsonc'],
    ['// /**|', 'jsonc'],
    ['/** text */|', 'jsonc'],
    ['/**\n */|', 'jsonc'],
    ['/*|', 'plaintext'],
    ['/*|', 'molang'],
    ['/*|', 'javascript']
  ] as const)(
    'leaves other syntax and languages to normal indentation: %j (%s)',
    (source, language) => {
      const view = editor(source, language)
      expect(jsoncCommentNewline(view.state, view.state.selection.main)).toBeNull()
    }
  )

  it('handles comment and ordinary cursors in the same Enter transaction', () => {
    const view = editor('/**| */\n{}')
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(3),
        EditorSelection.cursor(view.state.doc.length - 1)
      ])
    })
    enter(view)
    expect(view.state.doc.toString()).toBe('/**\n * \n */\n{\n\t\n}')
    expect(view.state.selection.ranges.map(range => range.head)).toEqual([7, 15])
  })

  it('keeps the cursor on the comment body with CRLF line endings', () => {
    const view = editor('/**|', 'jsonc', '\r\n')
    enter(view)
    expectSource(view, '/**\n * |\n */')
    expect(view.state.sliceDoc()).toBe('/**\r\n * \r\n */')
  })
})
