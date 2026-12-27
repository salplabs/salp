import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state'
import { indentUnit } from '@codemirror/language'
import type { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vite-plus/test'

import {
  applyLspSnippet,
  clearSnippetSessions,
  hasSnippetSession,
  nextSnippetStop,
  parseLspSnippet,
  prevSnippetStop,
  snippetSessions
} from './snippet'

function editor(doc: string, cursor = doc.length) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [snippetSessions(), indentUnit.of('\t')]
  })
  return {
    get state() {
      return state
    },
    dispatch(...specs: TransactionSpec[]) {
      state = state.update(...specs).state
    },
    type(text: string) {
      const { from, to } = state.selection.main
      state = state.update({
        changes: { from, to, insert: text },
        selection: EditorSelection.cursor(from + text.length),
        userEvent: 'input.type'
      }).state
    }
  }
}

function selected(view: { state: EditorState }) {
  const { from, to } = view.state.selection.main
  return view.state.sliceDoc(from, to)
}

const asView = (view: object) => view as unknown as EditorView

describe('parseLspSnippet', () => {
  it('fills bare and braced mirrors before and after the default', () => {
    const parsed = parseLspSnippet('$1 = "${1|name,title|}" (${1})$0')
    expect(parsed.text).toBe('name = "name" (name)')
    expect(parsed.fields.map(field => parsed.text.slice(field.from, field.to))).toEqual([
      'name',
      'name',
      'name',
      ''
    ])
    expect(parsed.closers).toEqual([12, 19])
  })

  it('lowers choice placeholders to their first choice', () => {
    const parsed = parseLspSnippet('<omit=${1|true,false|}, array=${2|concat,replace|}>')
    expect(parsed.text).toBe('<omit=true, array=concat>')
    expect(parsed.fields.map(field => parsed.text.slice(field.from, field.to))).toEqual([
      'true',
      'concat',
      ''
    ])
  })

  it('handles escapes, bare stops, nested placeholders and variables', () => {
    const parsed = parseLspSnippet('"$1": \\$\\}${2:a${3:b}} $TM_FILENAME${4:x\\}y}$0')
    expect(parsed.text).toBe('"": $}ab x}y')
    expect(parsed.stops).toBe(5)
    expect(
      parsed.fields.map(field => [field.stop, parsed.text.slice(field.from, field.to)])
    ).toEqual([
      [0, ''],
      [1, 'ab'],
      [2, 'b'],
      [3, 'x}y'],
      [4, '']
    ])
  })

  it('keeps backslashes that do not escape snippet syntax', () => {
    expect(parseLspSnippet('"a\\"b"').text).toBe('"a\\"b"')
  })

  it('adds an implicit final stop at the end', () => {
    const parsed = parseLspSnippet('"${1}"')
    expect(parsed.stops).toBe(2)
    expect(parsed.fields.at(-1)).toEqual({ stop: 1, from: 2, to: 2 })
    expect(parsed.closers).toEqual([1])
  })
})

describe('snippet sessions', () => {
  it('keeps mirrored defaults when tabbing directly to the final stop', () => {
    const view = editor('')
    applyLspSnippet(view, '${1:name} = $1', 0, 0)
    expect(nextSnippetStop(asView(view))).toBe(true)
    expect(view.state.doc.toString()).toBe('name = name')
    expect(view.state.selection.main.head).toBe(11)
  })

  it('tabs through stops and ends at the final stop', () => {
    const view = editor('')
    applyLspSnippet(view, 'fn(${1:value}, ${2:other})$0', 0, 0)
    expect(selected(view)).toBe('value')
    expect(nextSnippetStop(asView(view))).toBe(true)
    expect(selected(view)).toBe('other')
    expect(prevSnippetStop(asView(view))).toBe(true)
    expect(selected(view)).toBe('value')
    nextSnippetStop(asView(view))
    expect(nextSnippetStop(asView(view))).toBe(true)
    expect(view.state.selection.main.head).toBe(view.state.doc.length)
    expect(hasSnippetSession(view.state)).toBe(false)
    expect(nextSnippetStop(asView(view))).toBe(false)
  })

  it('continues the outer snippet after a nested one finishes', () => {
    const view = editor('{')
    applyLspSnippet(view, '"outer": {${1}},${0}', 1, 1)
    applyLspSnippet(
      view,
      '"inner": "${1}"${0}',
      view.state.selection.main.head,
      view.state.selection.main.head
    )
    view.type('x')
    expect(view.state.doc.toString()).toBe('{"outer": {"inner": "x"},')
    nextSnippetStop(asView(view))
    expect(view.state.selection.main.head).toBe('{"outer": {"inner": "x"'.length)
    nextSnippetStop(asView(view))
    expect(view.state.selection.main.head).toBe(view.state.doc.length)
    expect(hasSnippetSession(view.state)).toBe(false)
  })

  it('does not grow neighbouring stops when typing at a field edge', () => {
    const view = editor('')
    applyLspSnippet(view, '${1}${2}', 0, 0)
    view.type('ab')
    nextSnippetStop(asView(view))
    expect(view.state.selection.main.head).toBe(2)
    expect(selected(view)).toBe('')
  })

  it('ends a session when the cursor leaves its active stop', () => {
    const view = editor('x ')
    applyLspSnippet(view, '[${1}, ${2}]', 2, 2)
    view.dispatch({ selection: EditorSelection.cursor(0) })
    expect(hasSnippetSession(view.state)).toBe(false)
  })

  it('activates a stop selected with the pointer', () => {
    const view = editor('')
    applyLspSnippet(view, '[${1:a}, ${2:b}, ${3:c}]', 0, 0)
    view.dispatch({ selection: EditorSelection.cursor(8) })
    expect(hasSnippetSession(view.state)).toBe(true)
    nextSnippetStop(asView(view))
    expect(view.state.selection.main.head).toBe(view.state.doc.length)
  })

  it('indents continuation lines from the insertion line', () => {
    const view = editor('\t\t')
    applyLspSnippet(view, '{\n\t"a": ${1:1}\n}', 2, 2)
    expect(view.state.doc.toString()).toBe('\t\t{\n\t\t\t"a": 1\n\t\t}')
    expect(selected(view)).toBe('1')
  })

  it('clears every session at once', () => {
    const view = editor('')
    applyLspSnippet(view, '{${1}}', 0, 0)
    applyLspSnippet(view, '[${1}]', 1, 1)
    expect(clearSnippetSessions(asView(view))).toBe(true)
    expect(hasSnippetSession(view.state)).toBe(false)
  })

  it('installs session support on first use', () => {
    let state = EditorState.create({ doc: '' })
    const view = {
      get state() {
        return state
      },
      dispatch(...specs: TransactionSpec[]) {
        state = state.update(...specs).state
      }
    }
    applyLspSnippet(view, '(${1})', 0, 0)
    expect(hasSnippetSession(view.state)).toBe(true)
  })
})
