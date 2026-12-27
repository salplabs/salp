// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { countColumn, EditorSelection, EditorState, Text, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { getIndentation, getIndentUnit, indentUnit } from '@codemirror/language'
import { history, undo } from '@codemirror/commands'
import {
  projectIndentation,
  salpIndentService,
  salpInsertNewlineAndIndent,
  salpInsertPlainNewlineAndIndent,
  salpNewlineIndentText,
  SALP_INDENT_UNIT
} from './indent'
import { languageExtension } from './languageSupport'
import { salpEditorSetup } from './editorSetup'

function salpIndentExtensions(unit: string = SALP_INDENT_UNIT, tabSize = 4): Extension {
  return [indentUnit.of(unit), EditorState.tabSize.of(tabSize), salpIndentService()]
}

describe('salpIndentService', () => {
  it('uses contributed space indentation for Enter and the Tab indent unit', () => {
    const setup = [salpIndentExtensions(), languageExtension('yaml')]
    const view = new EditorView({
      state: EditorState.create({
        doc: '    description:',
        selection: { anchor: '    description:'.length },
        extensions: setup
      })
    })
    try {
      expect(salpInsertNewlineAndIndent(view)).toBe(true)
      expect(view.state.doc.toString()).toBe('    description:\n      ')
      expect(getIndentUnit(view.state)).toBe(2)
    } finally {
      view.destroy()
    }
  })

  it('inserts the spaces the project asks for', () => {
    const type = (doc: string) => {
      const view = new EditorView({
        state: EditorState.create({
          doc,
          selection: { anchor: doc.length },
          extensions: [projectIndentation(2, 4), salpEditorSetup(), languageExtension('json')]
        })
      })
      try {
        salpInsertNewlineAndIndent(view)
        return view.state.doc.toString()
      } finally {
        view.destroy()
      }
    }
    expect(type('{')).toBe('{\n  ')
    expect(type('{\n  "a": {')).toBe('{\n  "a": {\n    ')
    // Tabs the file still has become the project's spaces.
    expect(type('{\n\t"a": 1,')).toBe('{\n\t"a": 1,\n    ')
  })

  it('indents one level past the line that opened the bracket', () => {
    const state = EditorState.create({
      doc: '{ "a": [',
      extensions: [salpIndentExtensions()]
    })
    expect(getIndentation(state, state.doc.length)).toBe(4)
  })

  it('ignores braces inside strings and line comments', () => {
    const state = EditorState.create({
      doc: '{ "a{b": 1, // {\n',
      extensions: [salpIndentExtensions()]
    })
    expect(getIndentation(state, state.doc.length)).toBe(4)
  })

  it('keeps sibling indent after a closing brace comma', () => {
    const before = `{
  "minecraft:entity": {
    "component_groups": {
      "astroexp:clam_normal": {
        "minecraft:scale": {
          "value": 1
        },`
    const state = EditorState.create({
      doc: Text.of(before.split('\n')),
      extensions: [salpIndentExtensions()]
    })
    // Same indent as the `},` line (closes scale, still inside clam_normal).
    expect(countColumn(salpNewlineIndentText(state, before.length), state.tabSize)).toBe(8)
  })

  it('indents inside same-line braces', () => {
    const state = EditorState.create({
      doc: '{}',
      extensions: [salpEditorSetup(), languageExtension('json')]
    })
    expect(getIndentation(state, 1)).toBe(4)
  })

  it('detects tabs and preserves them after },', () => {
    const before = [
      '{',
      '\t"minecraft:entity": {',
      '\t\t"component_groups": {',
      '\t\t\t"astroexp:clam_normal": {',
      '\t\t\t\t"minecraft:scale": {',
      '\t\t\t\t\t"value": 1',
      '\t\t\t\t}',
      '\t\t\t},'
    ].join('\n')
    const doc = Text.of(before.split('\n'))
    const state = EditorState.create({
      doc,
      extensions: [salpIndentExtensions('\t')]
    })
    // Sibling under component_groups — real tabs, not two spaces per level.
    expect(salpNewlineIndentText(state, before.length)).toBe('\t\t\t')
  })

  it('after }, copies that line indent when brace depth would under-indent', () => {
    const before = '{\n\t"a": {\n\t\t"b": 1\n\t\t},'
    const doc = Text.of(before.split('\n'))
    const state = EditorState.create({
      doc,
      extensions: [salpIndentExtensions('\t')]
    })
    expect(salpNewlineIndentText(state, before.length)).toBe('\t\t')
  })

  it('indents one tab past the opener line for same-line nested opens', () => {
    const state = EditorState.create({
      doc: '\t{ "a": [',
      extensions: [salpIndentExtensions('\t')]
    })
    expect(salpNewlineIndentText(state, state.doc.length)).toBe('\t\t')
  })

  it('lines up with a space-indented opener instead of counting brackets', () => {
    const before = [
      '{',
      '  "interactions": [',
      '    {',
      '      "swing": true',
      '    },',
      '    {'
    ].join('\n')
    const state = EditorState.create({
      doc: before,
      extensions: [salpIndentExtensions()]
    })
    // `{` sits at four columns: one tab is the next level, not five.
    expect(salpNewlineIndentText(state, before.length)).toBe('\t\t')
  })

  it('keeps two-space sibling indent that does not land on a tab stop', () => {
    const before = '{\n  "a": 1,'
    const state = EditorState.create({
      doc: before,
      extensions: [salpIndentExtensions()]
    })
    expect(salpNewlineIndentText(state, before.length)).toBe('  ')
  })

  it('dedents a line that starts with a closing bracket to its opener', () => {
    const doc = '{\n  "a": [\n    {\n\t\t\t\t\t}'
    const state = EditorState.create({
      doc,
      extensions: [salpIndentExtensions()]
    })
    const closingLine = state.doc.line(4)
    expect(getIndentation(state, closingLine.from)).toBe(4)
  })
})

describe('salpInsertNewlineAndIndent', () => {
  function pressEnter(doc: string, cursor: number): EditorView {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(cursor),
        extensions: [salpIndentExtensions()]
      })
    })
    salpInsertNewlineAndIndent(view)
    return view
  }

  it('opens an indented line between a space-indented bracket pair', () => {
    const doc = '{\n    "a": [\n        {}\n    ]\n}'
    const view = pressEnter(doc, doc.indexOf('{}') + 1)
    expect(view.state.doc.toString()).toBe('{\n    "a": [\n        {\n\t\t\t\n\t\t}\n    ]\n}')
    expect(view.state.selection.main.head).toBe(doc.indexOf('{}') + 5)
    view.destroy()
  })

  it('puts a closing bracket after content on the opener indent', () => {
    const doc = '{\n\t"a": { "b": 1 }'
    const view = pressEnter(doc, doc.lastIndexOf('}'))
    expect(view.state.doc.toString()).toBe('{\n\t"a": { "b": 1 \n\t}')
    view.destroy()
  })
})

describe('contributed Smart Enter', () => {
  function editor(doc: string, extensions: Extension[] = [], anchor?: number) {
    const state = EditorState.create({
      doc,
      extensions: [salpIndentExtensions(), languageExtension('yaml'), ...extensions]
    })
    return new EditorView({
      state: state.update({
        selection: { anchor: anchor ?? state.doc.length }
      }).state
    })
  }

  it('continues a sequence and exits an empty item in separate undo steps', () => {
    const source = "mobs:\n  - 'zombie # [tag]' # [comment"
    const view = editor(source, [history()])
    try {
      salpInsertNewlineAndIndent(view)
      expect(view.state.doc.toString()).toBe(source + '\n  - ')
      expect(view.state.selection.main.head).toBe(view.state.doc.length)
      salpInsertNewlineAndIndent(view)
      expect(view.state.doc.toString()).toBe(source + '\n')
      expect(undo(view)).toBe(true)
      expect(view.state.doc.toString()).toBe(source + '\n  - ')
      expect(undo(view)).toBe(true)
      expect(view.state.doc.toString()).toBe(source)
    } finally {
      view.destroy()
    }
  })

  it.each([
    ['text: |2-\n  - words', '\n  '],
    ['text:\n  |\n  - ', '\n  '],
    ['text:\n  >\n  - words', '\n  '],
    ['text: |\n  first\n    deeper\n  - ', '\n  '],
    ['text: |2\n    deeper\n  - ', '\n  '],
    ['- &literal |\n  - words', '\n  '],
    ['text: "first\n  - words', '\n  '],
    ["text: 'first\n  - words", '\n  '],
    ['text: [\n  - words', '\n  '],
    ['  - key:', '\n      '],
    ['  - key: # comment', '\n      '],
    ['  - key: |', '\n      '],
    ['  - key: |4-', '\n        '],
    ["description: rock 'n roll\nkey:", '\n  '],
    ['label: Wave (east\nitems:\n  - zombie', '\n  - '],
    ['label: A [plain\nitems:\n  - zombie', '\n  - '],
    ['label: [http:"plain]\nitems:\n  - zombie', '\n  - '],
    ['label: She said "hello\nitems:\n  - zombie', '\n  - '],
    ['items:\n  - content ends in |', '\n  - ']
  ])('keeps ordinary Enter in %s', (source, suffix) => {
    const view = editor(source)
    try {
      salpInsertNewlineAndIndent(view)
      expect(view.state.doc.toString()).toBe(source + suffix)
    } finally {
      view.destroy()
    }
  })

  it.each([
    ['parent:\n  items:\n  - ', 'parent:\n  items:\n  '],
    ['items:\n    - first\n    - ', 'items:\n    - first\n'],
    ['items:\n  - key:\n      - ', 'items:\n  - key:\n    ']
  ])('exits an empty item to its authored parent in %s', (source, expected) => {
    const view = editor(source)
    try {
      salpInsertNewlineAndIndent(view)
      expect(view.state.doc.toString()).toBe(expected)
    } finally {
      view.destroy()
    }
  })

  it('keeps Enter inside an item with existing children', () => {
    const view = editor('- name: x\n  value: y', [], '- name: x'.length)
    try {
      salpInsertNewlineAndIndent(view)
      expect(view.state.doc.toString()).toBe('- name: x\n  \n  value: y')
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to)
    } finally {
      view.destroy()
    }
  })

  it('resumes sequences after literal content with unbalanced punctuation', () => {
    const source = 'text: |\n  [literal "text\nmobs:\n  - zombie'
    const view = editor(source)
    try {
      salpInsertNewlineAndIndent(view)
      expect(view.state.doc.toString()).toBe(source + '\n  - ')
    } finally {
      view.destroy()
    }
  })

  it('handles multiple carets and CRLF while Shift+Enter bypasses continuation', () => {
    const view = editor('- one\r\n- two', [
      EditorState.allowMultipleSelections.of(true),
      EditorState.lineSeparator.of('\r\n')
    ])
    try {
      view.dispatch({
        selection: EditorSelection.create([
          EditorSelection.cursor(view.state.doc.line(1).to),
          EditorSelection.cursor(view.state.doc.line(2).to)
        ])
      })
      salpInsertNewlineAndIndent(view)
      expect(view.state.sliceDoc()).toBe('- one\r\n- \r\n- two\r\n- ')
      expect(view.state.selection.ranges.map(range => range.head)).toEqual([
        view.state.doc.line(2).to,
        view.state.doc.line(4).to
      ])
      view.dispatch({ selection: { anchor: view.state.doc.line(3).to } })
      salpInsertPlainNewlineAndIndent(view)
      expect(view.state.sliceDoc()).toBe('- one\r\n- \r\n- two\r\n\r\n- ')
    } finally {
      view.destroy()
    }
  })
})
