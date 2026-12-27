import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { editorLineTarget } from './editorPanels'

function state(doc: string, head = 0) {
  return EditorState.create({ doc, selection: { anchor: head } })
}

describe('editorLineTarget', () => {
  it('parses absolute lines, columns, relatives, and percentages', () => {
    const doc = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n')
    const current = state(doc, doc.indexOf('line 10'))
    expect(editorLineTarget(current, '4')).toBe(current.doc.line(4).from)
    expect(editorLineTarget(current, '4:3')).toBe(current.doc.line(4).from + 3)
    expect(editorLineTarget(current, '+3', 10)).toBe(current.doc.line(13).from)
    expect(editorLineTarget(current, '-2', 10)).toBe(current.doc.line(8).from)
    expect(editorLineTarget(current, '50%')).toBe(current.doc.line(10).from)
  })

  it('clamps out-of-range lines and columns and rejects invalid input', () => {
    const current = state('one\ntwo\nthree', 0)
    expect(editorLineTarget(current, '99')).toBe(current.doc.line(3).from)
    expect(editorLineTarget(current, '2:99')).toBe(current.doc.line(2).to)
    expect(editorLineTarget(current, 'nope')).toBeNull()
    expect(editorLineTarget(current, '')).toBeNull()
  })
})
