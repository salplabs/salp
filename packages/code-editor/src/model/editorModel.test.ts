import { expect, it } from 'vite-plus/test'
import { json } from '../language/json'
import { MarkSet } from '../marks/markSet'
import { mapPosition } from './changes'
import { EditorDocument, UndoHistory } from './document'
import { EditorModel } from './editorModel'
import { createSelection, singleSelection } from './selection'

const insert = (model: EditorModel, at: number, text: string, group?: string) =>
  model.edit({
    changes: [{ from: at, to: at, insert: model.text.create(text) }],
    selection: singleSelection(at + text.length),
    group
  })

it('undoes typing in one step and restores the selection', () => {
  let time = 0
  const model = new EditorModel(new EditorDocument('ab', json, new UndoHistory(() => time)))
  model.select(singleSelection(1))
  insert(model, 1, 'x', 'type')
  insert(model, 2, 'y', 'type')
  time = 1000
  insert(model, 3, 'z', 'type')
  expect(model.text.toString()).toBe('axyzb')
  model.undo()
  expect(model.text.toString()).toBe('axyb')
  model.undo()
  expect([model.text.toString(), model.selection]).toEqual(['ab', singleSelection(1)])
  model.redo()
  model.redo()
  expect([model.text.toString(), model.selection]).toEqual(['axyzb', singleSelection(4)])
  expect(model.redo()).toBe(false)
})

it('applies several changes at once and undoes them together', () => {
  const model = new EditorModel(new EditorDocument('one two three'))
  const text = model.text.create('X')
  model.edit({
    changes: [
      { from: 8, to: 13, insert: text },
      { from: 0, to: 3, insert: text }
    ]
  })
  expect(model.text.toString()).toBe('X two X')
  model.undo()
  expect(model.text.toString()).toBe('one two three')
})

it('keeps undo correct while a file is still loading', () => {
  const model = new EditorModel(new EditorDocument('head\n'))
  insert(model, 0, '> ')
  model.edit({
    changes: [
      { from: model.text.length, to: model.text.length, insert: model.text.create('tail') }
    ],
    history: false
  })
  model.undo()
  expect(model.text.toString()).toBe('head\ntail')
})

it('maps positions through insertions and deletions', () => {
  const text = new EditorModel().text
  const changes = [
    { from: 2, to: 2, insert: text.create('abc') },
    { from: 4, to: 8, insert: text.create('') }
  ]
  expect([1, 2, 3, 6, 9].map(at => mapPosition(at, changes, -1))).toEqual([1, 2, 6, 7, 8])
  expect(mapPosition(2, changes, 1)).toBe(5)
})

it('merges overlapping carets and selections', () => {
  const ranges = [
    { anchor: 5, head: 9 },
    { anchor: 2, head: 2 },
    { anchor: 7, head: 12 },
    { anchor: 2, head: 2 }
  ]
  expect(createSelection(ranges, 2)).toEqual({
    ranges: [
      { anchor: 2, head: 2 },
      { anchor: 5, head: 12 }
    ],
    main: 1
  })
})

it('shares a document between editors that each have a selection', () => {
  const document = new EditorDocument('one two', json)
  const marks = new MarkSet()
  marks.set([4], [7], [1])
  document.track(marks)
  const first = new EditorModel(document)
  const second = new EditorModel(document)
  second.select(singleSelection(4, 7))
  insert(first, 0, '>> ')
  expect(second.text.toString()).toBe('>> one two')
  expect([first.selection, second.selection]).toEqual([singleSelection(3), singleSelection(7, 10)])
  expect(marks.nearest(0, 1)).toEqual({ from: 7, to: 10, value: 1 })
  second.undo()
  expect(first.text.toString()).toBe('one two')
  expect(first.selection).toEqual(singleSelection(0))
})

it('changes the language of a text and of what undoing brings back', () => {
  const document = new EditorDocument('/* a')
  const model = new EditorModel(document)
  insert(model, 4, ' b')
  document.language = json
  expect(model.text.stateAt(6)).not.toBe(0)
  model.undo()
  model.redo()
  expect(model.text.toString()).toBe('/* a b')
  expect(model.text.stateAt(6)).not.toBe(0)
})
