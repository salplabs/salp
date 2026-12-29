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

it('skips overlapping matches across a window and keeps the reversed main selection', () => {
  const start = 65_535
  const { model, selected } = open(' '.repeat(start) + '😀😀😀😀😀', 0)
  model.edit({ changes: [{ from: 6, to: 7, insert: model.text.create('!') }] })
  model.select(singleSelection(start + 8, start + 4))
  expect(selectAllOccurrences(model)).toBe(true)
  expect(selected()).toEqual([
    [start, start + 4],
    [start + 4, start + 8]
  ])
  expect(model.selection.main).toBe(1)
})

it('finds a full window of text at EOF and rejects longer selections', () => {
  const size = 65_536
  const word = 'a'.repeat(size - 1) + 'b'
  const { model, selected } = open(word + ' ' + word, 0)
  model.select(singleSelection(0, size + 1))
  expect(selectAllOccurrences(model)).toBe(false)
  model.select(singleSelection(0, size))
  expect(selectAllOccurrences(model)).toBe(true)
  expect(selected()).toEqual([
    [0, size],
    [size + 1, 2 * size + 1]
  ])
})

it('stops at the caret limit and falls back to the first match when the main is beyond it', () => {
  const { model } = open('x'.repeat(10_001), 0)
  model.select(singleSelection(10_000, 10_001))
  expect(selectAllOccurrences(model)).toBe(true)
  expect(model.selection.ranges).toHaveLength(10_000)
  expect(model.selection.ranges.at(-1)).toEqual({ anchor: 9999, head: 10_000 })
  expect(model.selection.main).toBe(0)
})

it('leaves different selected texts alone', () => {
  const { model } = open('foo bar', 0)
  const selection = {
    ranges: [
      { anchor: 0, head: 3 },
      { anchor: 4, head: 7 }
    ],
    main: 1
  }
  model.select(selection)
  expect(selectAllOccurrences(model)).toBe(false)
  expect(model.selection).toEqual(selection)
})
