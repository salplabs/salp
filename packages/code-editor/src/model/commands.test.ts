import { expect, it } from 'vite-plus/test'
import { json } from '../language/json'
import {
  characterAt,
  deleteBackward,
  deleteTo,
  indentSelection,
  insertNewline,
  moveByCharacter,
  moveByLines,
  moveByWord,
  typeText,
  wordAt
} from './commands'
import { EditorDocument } from './document'
import { EditorModel } from './editorModel'
import { mainRange, singleSelection } from './selection'

/** Builds a model from text with `|` at each caret, and shows one in the same way. */
function parse(marked: string): EditorModel {
  const parts = marked.split('|')
  const model = new EditorModel(new EditorDocument(parts.join(''), json))
  let at = 0
  const ranges = parts.slice(0, -1).map(part => ({ anchor: (at += part.length), head: at }))
  model.select({ ranges, main: 0 })
  return model
}
function show(model: EditorModel): string {
  let text = model.text.toString()
  for (const { head } of model.selection.ranges.toReversed())
    text = `${text.slice(0, head)}|${text.slice(head)}`
  return text
}
const after = (marked: string, command: (model: EditorModel) => void) => {
  const model = parse(marked)
  command(model)
  return show(model)
}

it('types at every caret', () => {
  expect(after('a|b|c', model => typeText(model, 'x'))).toBe('ax|bx|c')
})

it('closes brackets, steps over closers and deletes empty pairs', () => {
  expect(after('|', model => typeText(model, '{'))).toBe('{|}')
  expect(after('{|}', model => typeText(model, '}'))).toBe('{}|')
  expect(after('{|}', deleteBackward)).toBe('|')
  expect(after('|a', model => typeText(model, '{'))).toBe('{|a')
  expect(after('"a|', model => typeText(model, '"'))).toBe('"a"|')
})

it('indents new lines', () => {
  expect(after('  {|}', model => insertNewline(model, '  '))).toBe('  {\n    |\n  }')
  expect(after('  1,|', model => insertNewline(model, '  '))).toBe('  1,\n  |')
})

it('deletes adjacent carets once', () => {
  expect(after('ab|c|', deleteBackward)).toBe('a|')
  expect(after('foo b|ar|', model => deleteTo(model, at => moveByWord(model.text, at, -1)))).toBe(
    'foo |'
  )
})

it('moves over whole characters and words', () => {
  const { text } = new EditorModel(new EditorDocument('a👨‍👩‍👧b foo_bar: 1'))
  expect(moveByCharacter(text, 1, 1)).toBe(9)
  expect(moveByCharacter(text, 9, -1)).toBe(1)
  expect(moveByWord(text, 10, 1)).toBe(18)
  expect(wordAt(text, 13)).toEqual({ anchor: 11, head: 18 })
})

it('remembers the column across short lines', () => {
  const model = parse('long li|ne\n\n\tlong')
  const goals = moveByLines(model, 1, false, 4)
  expect(mainRange(model.selection).head).toBe(10)
  moveByLines(model, 1, false, 4, goals)
  // The tab is four columns wide.
  expect(mainRange(model.selection).head).toBe(15)
})

it('indents and outdents selected lines', () => {
  const model = new EditorModel(new EditorDocument('a\nb\nc'))
  model.select(singleSelection(0, 4))
  indentSelection(model, '  ', false)
  expect(model.text.toString()).toBe('  a\n  b\nc')
  indentSelection(model, '  ', true)
  expect(model.text.toString()).toBe('a\nb\nc')
})

it('finds the whole character at an offset', () => {
  const line = 'a👩‍👩‍👧é'
  expect([0, 1, 5, line.length - 1, line.length].map(offset => characterAt(line, offset))).toEqual([
    [0, 1],
    [1, 9],
    [1, 9],
    [9, line.length],
    [line.length, line.length]
  ])
})
