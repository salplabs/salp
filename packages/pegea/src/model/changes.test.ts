import { expect, it } from 'vite-plus/test'
import { json } from '../language/json'
import { Text } from '../text/text'
import { applyChanges, invertChanges } from './changes'
import { insertText, replaceSelections } from './commands'
import { EditorDocument } from './document'
import { EditorModel } from './editorModel'
import { singleSelection } from './selection'

it('keeps the order of touching deletions and insertions at the same offset', () => {
  const text = Text.of('abcd')
  const insert = Text.of('')
  const changes = [
    { from: 0, to: 1, insert },
    { from: 1, to: 2, insert },
    { from: 2, to: 2, insert: Text.of('🙂') },
    { from: 2, to: 2, insert: Text.of('!') },
    { from: 2, to: 3, insert }
  ]
  const after = applyChanges(text, changes)
  expect(after.toString()).toBe('🙂!d')
  expect(applyChanges(after, invertChanges(text, changes)).toString()).toBe('abcd')
})

it('preserves the document lexer across dense edits, a large paste and a distant edit', () => {
  const gap = ' '.repeat(200_000)
  const paste = '🙂'.repeat(20_000)
  const text = Text.of('abc' + gap + 'd', json)
  const after = applyChanges(text, [
    { from: 0, to: 1, insert: Text.of('"') },
    { from: 1, to: 2, insert: Text.of('é') },
    { from: 2, to: 3, insert: Text.of(paste) },
    { from: text.length - 1, to: text.length, insert: Text.of('"') }
  ])
  const expected = Text.of('"é' + paste + gap + '"', json)
  expect(after.toString()).toBe(expected.toString())
  for (const at of [1, 2, 40_002, after.length - 1, after.length])
    expect(after.stateAt(at)).toBe(expected.stateAt(at))
})

it('rejects invalid endpoints even inside a dense run', () => {
  const text = Text.of('abcde')
  const insert = Text.of('x')
  const first = { from: 0, to: 1, insert }
  const last = { from: 4, to: 5, insert }
  const reversed = { from: 3, to: 2, insert }
  for (const edits of [
    [first, reversed, last],
    [first, reversed],
    [{ from: -1, to: 0, insert }, last],
    [first, { from: 4, to: 6, insert }]
  ])
    expect(() => applyChanges(text, edits)).toThrow(RangeError)
})

it('keeps individual changes and shared selections through 10,000 replacements and history', () => {
  const source = 'foo 🙂\n'.repeat(10_000)
  const document = new EditorDocument(source)
  const model = new EditorModel(document)
  const other = new EditorModel(document)
  const ranges = Array.from({ length: 10_000 }, (_, i) => ({ anchor: i * 7, head: i * 7 + 3 }))
  model.select({ ranges, main: 4000 })
  other.select(singleSelection(7006))
  const counts: number[] = []
  document.subscribe(({ changes }) => {
    counts.push(changes.length)
    expect(changes[0]!.insert).toBe(changes.at(-1)!.insert)
  })
  insertText(model, 'é')
  const expected = source.replaceAll('foo', 'é')
  expect(other.text.toString()).toBe(expected)
  expect(other.selection).toEqual(singleSelection(5004))
  expect(model.selection.ranges[4000]).toEqual({ anchor: 20001, head: 20001 })
  model.undo()
  expect(other.text.toString()).toBe(source)
  expect(other.selection).toEqual(singleSelection(7006))
  expect(model.selection.ranges[4000]).toEqual(ranges[4000])
  model.redo()
  expect(other.text.toString()).toBe(expected)
  expect(other.selection).toEqual(singleSelection(5004))
  expect(counts).toEqual([10000, 10000, 10000])
  model.dispose()
  other.dispose()
})

it('distinguishes equal-length replacements and discards redo on the next edit', () => {
  const model = new EditorModel(new EditorDocument('a b c'))
  model.select({
    ranges: [0, 2, 4].map(anchor => ({ anchor, head: anchor + 1 })),
    main: 1
  })
  replaceSelections(model, (_, i) => ({ insert: i === 1 ? 'y' : 'x' }))
  expect(model.text.toString()).toBe('x y x')
  model.undo()
  expect(model.text.toString()).toBe('a b c')
  insertText(model, 'z')
  expect(model.redo()).toBe(false)
  expect(model.text.toString()).toBe('z z z')
  model.dispose()
})
