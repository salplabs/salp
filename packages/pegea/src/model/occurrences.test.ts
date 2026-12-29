import { expect, it } from 'vite-plus/test'
import { EditorDocument } from './document'
import { EditorModel } from './editorModel'
import { selectAllOccurrences, selectNextOccurrence } from './occurrences'
import { singleSelection } from './selection'

function open(text: string, caret: number) {
  const model = new EditorModel(new EditorDocument(text))
  model.select(singleSelection(caret))
  const selected = () => model.selection.ranges.map(({ anchor, head }) => [anchor, head])
  return { model, selected }
}

it('selects the word first, then one place after the other, around the end', () => {
  const { model, selected } = open('ab ab ab', 4)
  selectNextOccurrence(model)
  expect(selected()).toEqual([[3, 5]])
  selectNextOccurrence(model)
  selectNextOccurrence(model)
  expect(selected()).toEqual([
    [0, 2],
    [3, 5],
    [6, 8]
  ])
  expect(selectNextOccurrence(model)).toBe(false)
})

it('does not take white space for a word', () => {
  const { model, selected } = open('a    b', 3)
  selectNextOccurrence(model)
  expect(selected()).toEqual([[3, 3]])
  expect(selectAllOccurrences(model)).toBe(false)
  expect(selected()).toEqual([[3, 3]])
})

it('skips the main occurrence across EOF and undoes the selection separately', () => {
  const { model, selected } = open('a a a a', 4)
  selectNextOccurrence(model)
  selectNextOccurrence(model)
  expect(selectNextOccurrence(model, true)).toBe(true)
  expect(selected()).toEqual([
    [0, 1],
    [4, 5]
  ])
  selectNextOccurrence(model, true)
  expect(selected()).toEqual([
    [2, 3],
    [4, 5]
  ])
  model.undoSelection()
  expect(selected()).toEqual([
    [0, 1],
    [4, 5]
  ])
})
