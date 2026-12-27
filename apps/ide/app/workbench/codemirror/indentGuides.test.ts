// @vitest-environment jsdom
import { indentUnit } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'
import { projectIndentation } from './indent'
import { languageExtension } from './languageSupport'
import { activeIndentScope, indentGuides, indentLevels } from './indentGuides'

const source = [
  '{',
  '\t"a": {',
  '\t\t"b": 1,',
  '',
  '\t\t"c": [',
  '\t\t\t2',
  '\t\t]',
  '\t},',
  '',
  '\t"d": 3',
  '}'
].join('\n')

function stateFor(doc = source, selection = 0) {
  return EditorState.create({
    doc,
    selection: { anchor: selection },
    extensions: [languageExtension('jsonc'), indentUnit.of('\t'), EditorState.tabSize.of(4)]
  })
}

describe('indentLevels', () => {
  it('counts guides per indentation unit', () => {
    expect(indentLevels(stateFor(), 1, 11)).toEqual([0, 1, 2, 2, 2, 3, 2, 1, 1, 1, 0])
  })

  it('fills blank lines with the deeper neighbour, even at range edges', () => {
    expect(indentLevels(stateFor(), 4, 4)).toEqual([2])
    expect(indentLevels(stateFor(), 9, 9)).toEqual([1])
  })

  it("steps by the document's own indentation under the IDE's tab unit", () => {
    // The IDE always configures a tab unit, whatever the file uses.
    const ide = (doc: string) =>
      EditorState.create({ doc, extensions: [projectIndentation(null, 4)] })
    const twoSpaces = '{\n  "a": {\n    "b": [\n      1\n    ]\n  }\n}'
    expect(indentLevels(ide(twoSpaces), 1, 7)).toEqual([0, 1, 2, 3, 2, 1, 0])
    const fourSpaces = twoSpaces.replace(/^( +)/gm, spaces => spaces + spaces)
    expect(indentLevels(ide(fourSpaces), 1, 7)).toEqual([0, 1, 2, 3, 2, 1, 0])
    expect(indentLevels(ide(source), 1, 3)).toEqual([0, 1, 2])
  })
})

describe('activeIndentScope', () => {
  it('finds the innermost multi-line block around the cursor', () => {
    expect(activeIndentScope(stateFor(), source.indexOf('"b"'))).toEqual({
      startLine: 2,
      endLine: 8,
      level: 1
    })
  })

  it('skips blocks that do not enclose a full line', () => {
    expect(activeIndentScope(stateFor('{ "a": [1, 2] }'), 8)).toBeNull()
  })
})

describe('indentGuides', () => {
  let view: EditorView | undefined
  afterEach(() => view?.destroy())

  it('decorates indented lines and highlights the active block guide', () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: source,
        selection: { anchor: source.indexOf('"b"') },
        extensions: [
          languageExtension('jsonc'),
          indentUnit.of('\t'),
          EditorState.tabSize.of(4),
          indentGuides()
        ]
      })
    })
    const lines = [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')]
    expect(lines[0]!.classList.contains('cm-salp-guides')).toBe(false)
    expect(lines[2]!.style.getPropertyValue('--salp-guides')).toBe('2')
    expect(lines[2]!.classList.contains('cm-salp-guides-active')).toBe(true)
    expect(lines[2]!.style.getPropertyValue('--salp-guide-active')).toBe('1')
    expect(lines[9]!.classList.contains('cm-salp-guides-active')).toBe(false)
    expect(view.contentDOM.style.getPropertyValue('--salp-indent-unit')).toBe('4ch')
  })

  it('re-measures the step when the document is replaced from outside, not while typing', () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: '{\n    "a": {\n        "b": 1\n    }\n}',
        extensions: [languageExtension('jsonc'), indentUnit.of('\t'), indentGuides()]
      })
    })
    const line = () => view!.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[2]!
    expect(line().style.getPropertyValue('--salp-guides')).toBe('2')
    expect(view.contentDOM.style.getPropertyValue('--salp-indent-unit')).toBe('4ch')
    view.dispatch({ changes: { from: 0, insert: '\n  ' }, userEvent: 'input.type' })
    expect(view.contentDOM.style.getPropertyValue('--salp-indent-unit')).toBe('4ch')
    // A reload arrives without a user event.
    const reloaded = '{\n  "a": {\n    "b": 1\n  }\n}'
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: reloaded } })
    expect(view.contentDOM.style.getPropertyValue('--salp-indent-unit')).toBe('2ch')
    expect(line().style.getPropertyValue('--salp-guides')).toBe('2')
  })
})

describe('activeIndentScope without bracket nodes', () => {
  const doc = ['loop(3, {', '\tv.a = 1;', '', '\tv.b = 2;', '});', 'v.c = 3;'].join('\n')
  const state = (language?: string) =>
    EditorState.create({
      doc,
      extensions: [
        language ? languageExtension(language) : [],
        indentUnit.of('\t'),
        EditorState.tabSize.of(4)
      ]
    })

  it('finds the block by indentation in Molang and plain text', () => {
    for (const language of ['molang', undefined])
      expect(activeIndentScope(state(language), doc.indexOf('v.b'))).toEqual({
        startLine: 1,
        endLine: 5,
        level: 0
      })
  })

  it('has no block at the top level', () => {
    expect(activeIndentScope(state('molang'), doc.indexOf('v.c'))).toBeNull()
  })
})
