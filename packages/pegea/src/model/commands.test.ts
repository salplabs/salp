import { describe, expect, it } from 'vite-plus/test'
import { json } from '../language/json'
import { Text } from '../text/text'
import {
  characterAt,
  deleteBackward,
  deleteTo,
  insertText,
  moveByCharacter,
  moveByWord,
  typeText,
  wordAt
} from './commands'
import { copySelection, pasteText } from './copy'
import { EditorDocument } from './document'
import { EditorModel } from './editorModel'
import {
  bracketPair,
  commentBlocks,
  commentLines,
  copyLines,
  deleteLines,
  indentSelection,
  moveLines,
  selectLines,
  splitLine,
  transposeCharacters
} from './lineCommands'
import { insertNewline } from './newline'
import { singleSelection } from './selection'
import { wordPart } from './transform'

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

it('puts brackets around a selection and does not close them in front of words', () => {
  const model = new EditorModel(new EditorDocument('ab cd', json))
  model.select(singleSelection(0, 2))
  typeText(model, '[')
  expect(model.text.toString()).toBe('[ab] cd')
  expect(model.selection.ranges).toEqual([{ anchor: 1, head: 3 }])
  expect(after('|', model => typeText(model, '{', false))).toBe('{|')
})

describe('new lines', () => {
  const enter = (marked: string, unit = '\t', isSmart = true) =>
    after(marked, model => insertNewline(model, { unit, tabSize: 4 }, isSmart))

  it.each([
    ['  {|}', '  {\n    |\n  }', '  '],
    ['  1,|', '  1,\n  |', '  '],
    [
      '{\n    "a": [\n        {|}\n    ]\n}',
      '{\n    "a": [\n        {\n\t\t\t|\n\t\t}\n    ]\n}',
      '\t'
    ],
    ['{\n\t"a": { "b": 1 |}', '{\n\t"a": { "b": 1 \n\t|}', '\t'],
    ['\t{ "a": [|', '\t{ "a": [\n\t\t|', '\t'],
    ['{\n  "a": 1,|', '{\n  "a": 1,\n  |', '\t'],
    ['{\n\t"a": {\n\t\t"b": 1\n\t\t},|', '{\n\t"a": {\n\t\t"b": 1\n\t\t},\n\t\t|', '\t'],
    ['{ "a": "[", |  "b": 1 }', '{ "a": "[", \n\t|"b": 1 }', '\t']
  ])('indents after %j', (before, expected, unit) => {
    expect(enter(before, unit)).toBe(expected)
  })

  it.each([
    ['/**|', '/**\n * |\n */'],
    ['{\n\t/**|\n}', '{\n\t/**\n\t * |\n\t */\n}'],
    ['{ "value": /*| 1 }', '{ "value": /*\n * |1 }'],
    ['/**| */', '/**\n * |\n */'],
    ['/** text|   */', '/** text\n * |\n */'],
    ['/**|\n */', '/**\n * |\n */'],
    ['/**\n * first| second\n */', '/**\n * first\n * |second\n */'],
    ['/*\n\t* text| */', '/*\n\t* text\n\t* |\n\t*/'],
    ['/*\nplain text|\n*/', '/*\nplain text\n * |\n*/'],
    ['/**\n * text|', '/**\n * text\n * |'],
    ['"/**|"', '"/**\n|"'],
    ['// /**|', '// /**\n|'],
    ['/** text */|', '/** text */\n|']
  ])('continues comments after %j', (before, expected) => {
    expect(enter(before)).toBe(expected)
  })
})

it('moves, copies and deletes lines', () => {
  expect(after('a\nb|\nc', model => moveLines(model, -1))).toBe('b|\na\nc')
  expect(after('a\nb|\nc', model => moveLines(model, 1))).toBe('a\nc\nb|')
  expect(after('a|\nb|\nc', model => moveLines(model, 1))).toBe('c\na|\nb|')
  expect(after('a|\nb', model => moveLines(model, -1))).toBe('a|\nb')
  expect(after('a|\nb', model => copyLines(model, 1))).toBe('a\na|\nb')
  expect(after('a|\nb|', model => copyLines(model, -1))).toBe('a|\nb|\na\nb')
  expect(after('ab\nc|d\nef', deleteLines)).toBe('ab\ne|f')
  expect(after('ab\nc|d', deleteLines)).toBe('a|b')
  expect(after('a|b\nc\nd|e\nf', deleteLines)).toBe('c|\nf|')
  expect(after('a|b', deleteLines)).toBe('|')
  expect(
    after('a|b\nc', model => {
      selectLines(model)
      typeText(model, 'x')
    })
  ).toBe('x|c')
})

it('comments lines and blocks, and takes it back', () => {
  const toggle = (model: EditorModel) => commentLines(model, 'toggle')
  expect(after('  a|b', toggle)).toBe('  // a|b')
  expect(after('  // a|b', toggle)).toBe('  a|b')
  expect(after('a|\n\n  b|', toggle)).toBe('// a|\n\n//   b|')
  expect(after('|a', model => commentLines(model, 'remove'))).toBe('|a')
  // Several carets on a line, and one where the comment starts.
  expect(after('|a|b|\n|  c|d', toggle)).toBe('// |a|b|\n// |  c|d')
  expect(after(' a|', commentBlocks)).toBe(' /* a| */')
  expect(after(' /* a| */', commentBlocks)).toBe(' a|')
  expect(after(' a| b|\nc|', commentBlocks)).toBe(' /* a| b| */\n/* c| */')
})

it('splits lines and swaps characters', () => {
  expect(after('a|b', splitLine)).toBe('a|\nb')
  expect(after('a|b', transposeCharacters)).toBe('ba|')
  expect(after('ab|', transposeCharacters)).toBe('ba|')
})

it('copies each range on its own line and preserves the last selection ending', () => {
  const model = parse('|ab\ncd\nef')
  model.select({
    main: 0,
    ranges: [
      { anchor: 1, head: 0 },
      { anchor: 2, head: 2 },
      { anchor: 3, head: 6 },
      { anchor: 8, head: 6 }
    ]
  })
  expect(copySelection(model)).toEqual({
    text: 'a\nab\ncd\nef',
    parts: [
      { from: 0, to: 1 },
      { from: 0, to: 3 },
      { from: 3, to: 6 },
      { from: 6, to: 8 }
    ]
  })
})

it('copies repeated lines and only adds a newline for a lone empty last line', () => {
  expect(copySelection(parse('a|b|\n|'))!.text).toBe('ab\nab\n')
  expect(copySelection(parse('ab\n|'))!.text).toBe('\n')
  expect(copySelection(parse('|'))!.text).toBe('\n')
})

it('pastes a line at every caret, and whole lines above theirs', () => {
  const paste = (text: string) => (model: EditorModel) => pasteText(model, text)
  expect(after('a|\nb|', paste('1\r\n2\r\n'))).toBe('a1|\nb2|')
  expect(after('a|\nb|', paste('1\n2\n3'))).toBe('a1\n2\n3|\nb1\n2\n3|')
  const copyAnd = (model: EditorModel) => pasteText(model, copySelection(model)!.text)
  expect(after('a|b\nc', copyAnd)).toBe('ab\na|b\nc')
  expect(after('a|b\nc|', copyAnd)).toBe('ab\na|b\nc\nc|')
  expect(after('a|\n', paste('other\n'))).toBe('aother\n|\n')
})

it('finds the other bracket of a pair', () => {
  const { text } = new EditorModel(new EditorDocument('{ "}": [1] }', json))
  text.readBrackets(Infinity)
  expect(bracketPair(text, 0)).toEqual({ from: 0, to: 11 })
  expect(bracketPair(text, 10)).toEqual({ from: 9, to: 7 })
  expect(bracketPair(text, 4)).toBeUndefined()
})

it('deletes adjacent carets once', () => {
  expect(after('ab|c|', deleteBackward)).toBe('a|')
  expect(after('foo b|ar|', model => deleteTo(model, at => moveByWord(model.text, at, -1)))).toBe(
    'foo |'
  )
})

it.each([-1, 1] as const)('scans a long word in chunks when deleting towards %i', direction => {
  const word = 'x'.repeat(1_000_000)
  const model = parse(direction < 0 ? word + '|!' : '!|' + word)
  const { text } = model
  const slice = text.slice.bind(text)
  let reads = 0
  text.slice = (from, to) => {
    reads++
    return slice(from, to)
  }
  deleteTo(model, at => moveByWord(text, at, direction))
  expect(show(model)).toBe(direction < 0 ? '|!' : '!|')
  expect(reads).toBeLessThan(4000)
})

it('moves over whole characters and words', () => {
  const { text } = new EditorModel(new EditorDocument('a👨‍👩‍👧b foo_bar: 1'))
  expect(moveByCharacter(text, 1, 1)).toBe(9)
  expect(moveByCharacter(text, 9, -1)).toBe(1)
  expect(moveByWord(text, 10, 1)).toBe(18)
  expect(wordAt(text, 13)).toEqual({ anchor: 11, head: 18 })
})

it('deletes a joined character even when the search window cuts an emoji in half', () => {
  const joined = '👩\u200d'.repeat(21) + '👩'
  expect(
    after(`|${joined}b`, model => deleteTo(model, at => moveByCharacter(model.text, at, 1)))
  ).toBe('|b')
  expect(after(`a${joined}|`, deleteBackward)).toBe('a|')
})

it('never splits a visible character', () => {
  const text = (source: string) => new EditorModel(new EditorDocument(source)).text
  const heart = text('ab ❤️cd')
  expect(moveByWord(heart, 5, -1)).toBe(3)
  expect(moveByWord(heart, 3, 1)).toBe(5)
  expect(moveByWord(heart, 7, -1)).toBe(5)
  expect(wordPart(heart, 5, -1)).toBe(3)
  expect(wordPart(heart, 7, -1)).toBe(5)
  // A key is a digit with two marks, and here the second one is a part of a word again.
  const key = text('+1️⃣+')
  expect(moveByWord(key, 1, 1)).toBe(4)
  expect(moveByWord(key, 4, -1)).toBe(1)
  const long = text(`a=${'\u0338'.repeat(200)}b`)
  expect(moveByCharacter(long, 1, 1)).toBe(202)
  expect(moveByCharacter(long, 202, -1)).toBe(1)
  expect(moveByWord(long, 203, -1)).toBe(1)
})

it('indents and outdents selected lines', () => {
  const model = new EditorModel(new EditorDocument('a\nb\nc'))
  model.select(singleSelection(0, 4))
  const spaces = { unit: '  ', tabSize: 4 }
  indentSelection(model, spaces, false)
  expect(model.text.toString()).toBe('  a\n  b\nc')
  indentSelection(model, spaces, true)
  expect(model.text.toString()).toBe('a\nb\nc')
  const outdent = (model: EditorModel) => indentSelection(model, { unit: '\t', tabSize: 4 }, true)
  expect(after('      a|\n\t\tb|\n  c|', outdent)).toBe('  a|\n\tb|\nc|')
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

it('rebases multiline paste at indentation without changing inline paste', () => {
  expect(after('  |', model => pasteText(model, '    first\n      next\n    last'))).toBe(
    '  first\n    next\n  last|'
  )
  expect(after('x|', model => pasteText(model, 'a\nb'))).toBe('xa\nb|')
})

it('counts the brackets of a long text inserted both in code and in a comment', () => {
  const model = parse('|x\n/*\n|\n|\n|\n')
  insertText(model, '{ "a": [\n'.repeat(200))
  const { text } = model
  const fresh = Text.of(text.toString(), json)
  expect(text.depthAt(text.length)).toBe(fresh.depthAt(text.length))
  expect(text.openerBefore(text.length)).toBe(fresh.openerBefore(text.length))
  expect(fresh.depthAt(text.length)).toBe(400)
})
