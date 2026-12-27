import { EditorSelection, EditorState } from '@codemirror/state'
import { expect, it } from 'vite-plus/test'
import { cursorDetail } from './CodeContextMenu'

const state = (selection: EditorSelection) =>
  EditorState.create({
    doc: 'one\ntwo\nthree',
    selection,
    extensions: EditorState.allowMultipleSelections.of(true)
  })

it('says where the cursor is, or how much Cut and Copy would take', () => {
  expect(cursorDetail(state(EditorSelection.single(6)))).toBe('Ln 2, Col 3')
  expect(cursorDetail(state(EditorSelection.single(4, 7)))).toBe('3 characters selected')
  expect(cursorDetail(state(EditorSelection.single(0, 10)))).toBe('3 lines selected')
  expect(
    cursorDetail(
      state(EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(5)]))
    )
  ).toBe('2 selections')
})
