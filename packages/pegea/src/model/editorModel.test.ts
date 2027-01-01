import { expect, it } from 'vite-plus/test'
import { json } from '../language/json'
import { MarkSet } from '../marks/markSet'
import { changesTo, mapPosition, type Changes } from './changes'
import { EditorDocument, UndoHistory } from './document'
import { EditorModel } from './editorModel'
import { createSelection, mapSelection, singleSelection, type Selection } from './selection'
import { Text } from '../text/text'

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

it('keeps outside edits when undo and redo move past them', () => {
  const model = new EditorModel(new EditorDocument('ab'))
  insert(model, 1, 'X')
  insert(model, 2, 'Y')
  model.undo()
  model.edit({ history: false, changes: [{ from: 0, to: 0, insert: Text.of('>') }] })
  model.redo()
  expect(model.text.toString()).toBe('>aXYb')
  model.undo()
  model.undo()
  expect(model.text.toString()).toBe('>ab')
})

it('does not undo over text replaced from outside', () => {
  const model = new EditorModel(new EditorDocument('ab'))
  insert(model, 1, 'X')
  model.edit({ history: false, changes: [{ from: 1, to: 2, insert: Text.of('new') }] })
  expect(model.undo()).toBe(false)
  expect(model.text.toString()).toBe('anewb')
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

function mapIndividually({ ranges, main }: Selection, changes: Changes): Selection {
  return createSelection(
    ranges.map(({ anchor, head }) => ({
      anchor: mapPosition(anchor, changes, -1),
      head: mapPosition(head, changes, -1)
    })),
    main
  )
}

it('matches individual mapping for every pair of directed ranges around touching edits', () => {
  const positions = [0, 1, 2, 3, 4, 5]
  const ranges = positions.flatMap(anchor => positions.map(head => ({ anchor, head })))
  const changes = [
    { from: 0, to: 0, insert: Text.of('x') },
    { from: 1, to: 3, insert: Text.of('') },
    { from: 3, to: 3, insert: Text.of('ab') },
    { from: 3, to: 4, insert: Text.of('y') }
  ]
  // External ranges can arrive in either order. Normalize them before selecting.
  for (const first of ranges) {
    for (const second of ranges) {
      const selection = createSelection([first, second], 0)
      expect(mapSelection(selection, changes)).toEqual(mapIndividually(selection, changes))
    }
  }
})

it('maps both editors through touching changes before restoring the history selection', () => {
  const document = new EditorDocument('0123456789abcdef')
  const writer = new EditorModel(document)
  const reader = new EditorModel(document)
  const selection = createSelection(
    [
      { anchor: 4, head: 0 },
      { anchor: 4, head: 6 },
      { anchor: 7, head: 7 },
      { anchor: 10, head: 8 },
      { anchor: 15, head: 15 }
    ],
    2
  )
  writer.select(selection)
  reader.select(
    createSelection(
      [
        { anchor: 14, head: 9 },
        { anchor: 2, head: 2 }
      ],
      0
    )
  )
  expect(reader.selection.main).toBe(1)
  const seen: Selection[] = []
  for (const model of [writer, reader]) {
    let previous = model.selection
    model.subscribe(({ changes }) => {
      if (changes.length) {
        expect(model.selection).toEqual(mapIndividually(previous, changes))
        seen.push(model.selection)
      }
      previous = model.selection
    })
  }
  writer.edit({
    changes: [
      { from: 1, to: 2, insert: writer.text.create('abc') },
      { from: 4, to: 4, insert: writer.text.create('x') },
      { from: 4, to: 4, insert: writer.text.create('y') },
      { from: 4, to: 7, insert: writer.text.create('') },
      { from: 7, to: 8, insert: writer.text.create('') },
      { from: 9, to: 10, insert: writer.text.create('Z') }
    ]
  })
  const edited = writer.selection
  expect(edited.main).toBe(1)
  expect(writer.undo()).toBe(true)
  expect(writer.selection).toEqual(selection)
  expect(writer.redo()).toBe(true)
  expect(writer.selection).toEqual(edited)
  expect(seen).toHaveLength(6)
})

it('restores a grouped edit from another view and clamps a shortened history selection', () => {
  const document = new EditorDocument('0123456789')
  const writer = new EditorModel(document)
  const reader = new EditorModel(document)
  writer.select(
    createSelection(
      [
        { anchor: 10, head: 10 },
        { anchor: 9, head: 5 },
        { anchor: 2, head: 0 }
      ],
      0
    )
  )
  reader.select(singleSelection(3))
  const group = Symbol()
  for (const at of [0, 2]) {
    writer.edit({
      group,
      changes: [{ from: at, to: at, insert: writer.text.create('x') }],
      selection: singleSelection(at + 1)
    })
  }
  // An external truncation survives undo. The last caret collapses onto the reversed range.
  document.edit({ history: false, changes: [{ from: 9, to: 12, insert: writer.text.create('') }] })
  const beforeUndo = reader.selection
  expect(reader.undo()).toBe(true)
  expect(document.text.toString()).toBe('0123456')
  expect(reader.selection).toEqual({
    ranges: [
      { anchor: 2, head: 0 },
      { anchor: 7, head: 5 }
    ],
    main: 1
  })
  expect(writer.selection).toEqual(singleSelection(1))
  expect(reader.redo()).toBe(true)
  expect(reader.selection).toEqual(beforeUndo)
  expect(writer.selection).toEqual(singleSelection(2))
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

it('undoes deleting in a row as one change', () => {
  const model = new EditorModel(new EditorDocument('abcdef'))
  const remove = (from: number) =>
    model.edit({
      changes: [{ from, to: from + 1, insert: model.text.create('') }],
      group: 'delete'
    })
  remove(3)
  remove(2)
  remove(2)
  expect(model.text.toString()).toBe('abf')
  model.undo()
  expect(model.text.toString()).toBe('abcdef')
  model.redo()
  expect(model.text.toString()).toBe('abf')
})

it('finds the change between a text and a string', () => {
  const long = 'line of text\n'.repeat(10_000)
  const cases = [
    ['', ''],
    ['', 'abc'],
    ['abc', ''],
    ['aaa', 'aa'],
    ['aa', 'aaaa'],
    ['abcabc', 'abc'],
    [long, `${long.slice(0, 70_000)}TYPED${long.slice(70_000)}`],
    [long, long.slice(0, 100) + long.slice(90_000)],
    [long, `x${long}`],
    [long, `${long}x`],
    [long, long]
  ] as const
  for (const [before, after] of cases) {
    const text = Text.of(before)
    const changes = changesTo(text, after)
    expect(text.edit(changes).toString()).toBe(after)
    expect(changes.length).toBe(before === after ? 0 : 1)
  }
  const [change] = changesTo(Text.of(long), `${long.slice(0, 70_000)}TYPED${long.slice(70_000)}`)
  expect([change!.from, change!.to, change!.insert.toString()]).toEqual([70_000, 70_000, 'TYPED'])
  // Both start with the same unit, and then both end with the same one.
  expect(changesTo(Text.of('a😀b'), 'a😁b')[0]).toMatchObject({ from: 1, to: 3 })
  expect(changesTo(Text.of('a\u{1f600}b'), 'a\u{1fa00}b')[0]).toMatchObject({ from: 1, to: 3 })
})

it('changes nothing while the application refuses edits', () => {
  const model = new EditorModel(new EditorDocument('ab'))
  model.document.canEdit = () => false
  expect(insert(model, 1, 'x')).toBe(false)
  expect([model.text.toString(), model.selection]).toEqual(['ab', singleSelection(0)])
  expect(model.undo()).toBe(false)
})
