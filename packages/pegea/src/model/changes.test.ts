import { expect, it, vi } from 'vite-plus/test'
import { javascript } from '../language/javascript'
import { json } from '../language/json'
import { MarkBuffer, MarkSet } from '../marks/markSet'
import { CHUNK_SIZE, Text } from '../text/text'
import { applyChanges, invertChanges, type Change } from './changes'
import { deleteBackward, deleteTo, insertText, replaceSelections, typeText } from './commands'
import { EditorDocument, type Update } from './document'
import { EditorModel } from './editorModel'
import { singleSelection } from './selection'

it('keeps bracket summaries independent when surrounding code and a comment', () => {
  const block = ' '.repeat(1024)
  const comment = '//'.padEnd(block.length)
  const model = new EditorModel(new EditorDocument(block + comment + block, json))
  model.select({
    ranges: [
      { anchor: 0, head: 1024 },
      { anchor: 2048, head: 3072 }
    ],
    main: 0
  })
  typeText(model, '{')
  // Keep the two openers separated by a comment. Only the first is code.
  const insert = model.text.create('')
  model.edit({
    changes: [
      { from: 1, to: 1026, insert },
      { from: 2051, to: 3076, insert }
    ]
  })
  expect(model.text.toString()).toBe('{' + comment + '{')
  model.text.readBrackets(10)
  expect(model.text.openerBefore(model.text.length)).toBe(0)
  model.dispose()
})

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
  // This mark is in a gap copied by batching. It must still move as a separate span.
  const marks = new MarkSet()
  marks.set([7004], [7006], [42])
  const untrack = document.track(marks)
  const counts: number[] = []
  document.subscribe(({ changes }) => {
    counts.push(changes.length)
    const found = new MarkBuffer()
    marks.collect(0, document.text.length, found)
    expect(found.length).toBe(1)
    const start = counts.length === 2 ? 7004 : 5002
    expect([found.from[0], found.to[0], found.value[0]]).toEqual([start, start + 2, 42])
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
  untrack()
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

// Replay the exact edits a document observer receives using the original,
// unbatched algorithm. This also checks the coordinates sent on undo and redo.
function replay({ before, changes }: Update) {
  return changes.reduceRight((text, { from, to, insert }) => text.replace(from, to, insert), before)
}

it.each([-1, 0, 1])('preserves same-offset insert order at one chunk plus %i units', delta => {
  const document = new EditorDocument('[]', json)
  const model = new EditorModel(document)
  const updates: Update[] = []
  document.subscribe(update => updates.push(update))
  // The tail after the first insertion has CHUNK_SIZE + delta UTF-16 units.
  const parts = ['/*', 'x'.repeat(63 + delta)]
  for (let i = 1; i < CHUNK_SIZE / 64; i++) parts.push(String(i).padStart(64, ' '))
  parts.push('*')
  const changes = parts.map(part => ({ from: 1, to: 1, insert: Text.of(part) }))
  const expected = '[' + parts.join('') + ']'
  model.edit({ changes })
  model.undo()
  model.redo()
  expect(updates.map(update => update.after.toString())).toEqual([expected, '[]', expected])
  for (const update of updates) {
    expect(update.changes.length).toBe(parts.length)
    expect(replay(update).toString()).toBe(update.after.toString())
  }
  expect(updates[0]!.changes.map(change => change.insert.toString())).toEqual(parts)
  model.dispose()
})

it.each([json, javascript])(
  'matches individual edits across seeded batches with $name',
  language => {
    let seed = 129
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed >>> 8) % limit
    }
    const pieces = ['', '/*', '*/', '//\n', '\\', '"', '🙂', '`', '${', '}', '[]']
    const lengths = [0, 0, 1, 2, 65, 1024, 1025]
    const nextLength = () => lengths[next(lengths.length)]!
    const document = new EditorDocument('{"a": [1, "🙂"]} /*x*/\n'.repeat(12000), language)
    const model = new EditorModel(document)
    const updates: Update[] = []
    document.subscribe(update => updates.push(update))
    const snapshots = [model.text.toString()]
    for (let round = 0; round < 8; round++) {
      const changes: Change[] = []
      let end = CHUNK_SIZE - 128
      for (let i = 0; i < 80; i++) {
        const from = end + nextLength()
        end = from + (i === 40 && round % 2 ? CHUNK_SIZE + 1 : nextLength())
        const piece = pieces[next(pieces.length)]!
        const source =
          i === 40 && !(round % 2) ? '/*🙂*/\n'.repeat(5000) : piece.padEnd(nextLength(), ' ')
        const insert = Text.of(source, i % 2 ? javascript : json)
        changes.push({ from, to: end, insert })
      }
      model.edit({ changes })
      snapshots.push(model.text.toString())
    }
    for (const snapshot of snapshots.slice(0, -1).reverse()) {
      expect(model.undo()).toBe(true)
      expect(model.text.toString()).toBe(snapshot)
    }
    for (const snapshot of snapshots.slice(1)) {
      expect(model.redo()).toBe(true)
      expect(model.text.toString()).toBe(snapshot)
    }
    expect(updates).toHaveLength(24)
    for (const update of updates) {
      expect(update.changes).toHaveLength(80)
      const { after } = update
      const reference = replay(update)
      const source = reference.toString()
      expect(after.toString()).toBe(source)
      expect(after.lines).toBe(reference.lines)
      for (const at of [
        CHUNK_SIZE - 1,
        CHUNK_SIZE,
        CHUNK_SIZE + 1,
        next(source.length),
        source.length
      ]) {
        expect(after.lineAt(at)).toBe(reference.lineAt(at))
        expect(after.stateAt(at)).toBe(language.advance(source, 0, at, 0))
        expect(after.depthAt(at)).toBe(reference.depthAt(at))
      }
    }
    model.dispose()
  }
)

it('undoes what several carets typed or deleted in a row as one change each', () => {
  // Next to each other, one character apart, and at both ends.
  const source = 'abcdefghijklmnopqrstuvwxyz'
  const places = [0, 5, 6, 8, 15, 26]
  const ranges = places.map(at => ({ anchor: at, head: at }))
  const bursts: Record<string, (model: EditorModel) => void> = {
    type: model => insertText(model, 'é'),
    'delete backward': model => deleteBackward(model),
    'delete forward': model => deleteTo(model, at => Math.min(at + 1, model.text.length))
  }
  for (const [name, run] of Object.entries(bursts)) {
    const model = new EditorModel(new EditorDocument(source))
    const updates: Update[] = []
    model.select({ ranges, main: 2 })
    const { selection } = model
    for (let count = 0; count < 4; count++) run(model)
    const after = model.text.toString()
    const unsubscribe = model.document.subscribe(update => updates.push(update))
    while (model.undo());
    expect(model.text.toString(), name).toBe(source)
    expect(model.selection, name).toEqual(selection)
    if (name === 'type') {
      expect(updates).toHaveLength(1)
      expect(updates[0]!.changes).toHaveLength(places.length)
    }
    while (model.redo());
    expect(model.text.toString(), name).toBe(after)
    for (const update of updates) expect(replay(update).toString()).toBe(update.after.toString())
    unsubscribe()
    model.dispose()
  }
})

it('restores a single caret inside a JSON brace pair after deleting and undoing', () => {
  const model = new EditorModel(new EditorDocument('🙂 ', json))
  model.select(singleSelection(3))
  typeText(model, '{')
  expect(model.text.toString()).toBe('🙂 {}')
  expect(model.selection).toEqual(singleSelection(4))
  deleteBackward(model)
  expect(model.text.toString()).toBe('🙂 ')
  model.undo()
  expect(model.text.toString()).toBe('🙂 {}')
  expect(model.selection).toEqual(singleSelection(4))
  typeText(model, '}')
  expect(model.text.toString()).toBe('🙂 {}')
  expect(model.selection).toEqual(singleSelection(5))
  model.dispose()
})

it('keeps a word that is replaced everywhere only once for undoing', () => {
  const text = Text.of('fox bee fox cat fox')
  const insert = Text.of('mouse')
  const changes = [0, 4, 8, 12, 16].map(from => ({ from, to: from + 3, insert }))
  const inverse = invertChanges(text, changes)
  expect(inverse.map(change => change.insert.toString())).toEqual([
    'fox',
    'bee',
    'fox',
    'cat',
    'fox'
  ])
  const same = invertChanges(text, [changes[0]!, changes[2]!, changes[4]!])
  expect(new Set(same.map(change => change.insert)).size).toBe(1)
  expect(applyChanges(applyChanges(text, changes), inverse).toString()).toBe(text.toString())
})

it('reads no large text that is taken out', () => {
  const size = 100_000
  const text = Text.of('x'.repeat(2 * size))
  const slice = vi.spyOn(text, 'slice')
  const insert = Text.of('y')
  const changes = [
    { from: 0, to: size, insert },
    { from: size, to: 2 * size, insert }
  ]
  const inverse = invertChanges(text, changes)
  expect(slice).not.toHaveBeenCalled()
  expect(applyChanges(applyChanges(text, changes), inverse).toString()).toBe(text.toString())
})
