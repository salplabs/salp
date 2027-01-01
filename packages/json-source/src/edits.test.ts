import { Strings } from '@salplabs/columns'
import { EditorDocument } from '@salplabs/pegea/document'
import { describe, expect, it } from 'vite-plus/test'
import { Edits } from './edits'
import { changesFor, type JsonEdit } from './jsonEdit'
import { NONE, Tape } from './tape'

function run(source: string, change: (tape: Tape, edits: Edits) => unknown): string | null {
  const document = new EditorDocument(source)
  const tape = new Tape(document.text, new Strings())
  const edits = new Edits(tape)
  if (change(tape, edits) === false) return null
  document.edit({ changes: edits.finish() })
  return document.text.toString()
}

const move = (source: string, from: number, to: number, pointer = '') =>
  run(source, (tape, edits) => edits.move(tape.find(pointer), from, to))

describe('moving members', () => {
  it('moves members past others with their commas in place', () => {
    const source = '{\n  "a": 1,\n  "b": [1, 2],\n  "c": 3\n}'
    expect(move(source, 0, 2)).toBe('{\n  "b": [1, 2],\n  "c": 3,\n  "a": 1\n}')
    expect(move(source, 2, 0)).toBe('{\n  "c": 3,\n  "a": 1,\n  "b": [1, 2]\n}')
    expect(move('{"list": [1, 2, 3]}', 0, 1, '/list')).toBe('{"list": [2, 1, 3]}')
  })

  it('takes comments along', () => {
    const source =
      '{\n  // About a\n  "a": 1, // one\n  /* About b */\n  "b": 2 // two\n  // The end\n}'
    expect(move(source, 0, 1)).toBe(
      '{\n  /* About b */\n  "b": 2, // two\n  // About a\n  "a": 1 // one\n  // The end\n}'
    )
  })

  it('leaves a list alone when a comment would swallow what follows', () => {
    expect(move('[1, // one\n 2, 3]', 0, 1)).toBeNull()
  })

  it('does nothing for places that are not there', () => {
    expect(move('[1, 2]', 0, 2)).toBeNull()
    expect(move('[1, 2]', 1, 1)).toBeNull()
  })
})

it('writes a value behind another one', () => {
  const copy = (source: string, pointer: string, key: string | null) =>
    run(source, (tape, edits) => {
      const entry = tape.find(pointer)
      edits.insertAfter(entry, key, edits.copy(entry))
    })
  expect(copy('[1, 2, 3]', '/1', null)).toBe('[1, 2, 2, 3]')
  expect(copy('{\n  "a": {\n    "x": 1\n  } // note\n}', '/a', 'b')).toBe(
    '{\n  "a": {\n    "x": 1\n  },\n  "b": {\n    "x": 1\n  } // note\n}'
  )
})

it('adds one after the other to the same container', () => {
  const add = (source: string) =>
    run(source, (_, edits) => {
      edits.append(0, 'x', 1)
      edits.append(0, 'y', { z: 2 })
    })
  expect(add('{}')).toBe('{\n  "x": 1,\n  "y": {\n    "z": 2\n  }\n}')
  expect(add('{\n  "a": 0 // zero\n}')).toBe(
    '{\n  "a": 0, // zero\n  "x": 1,\n  "y": {\n    "z": 2\n  }\n}'
  )
  expect(add('{ "a": 0, "b": 1 }')).toBe(
    '{\n  "a": 0,\n  "b": 1,\n  "x": 1,\n  "y": {\n    "z": 2\n  }\n}'
  )
})

describe('edits by pointer', () => {
  const edit = (source: string, edit: JsonEdit) => {
    const document = new EditorDocument(source)
    const changes = changesFor(new Tape(document.text, new Strings()), edit)
    if (!changes) return null
    document.edit({ changes })
    return document.text.toString()
  }

  it('sets, adds, renames and removes', () => {
    expect(edit('{"a": 1}', { kind: 'set', pointer: '/a', value: true })).toBe('{"a": true}')
    expect(edit('{"a": 1}', { kind: 'set', pointer: '/b~1c', value: 2 })).toBe('{"a": 1, "b/c": 2}')
    expect(edit('{"a": [1]}', { kind: 'append', pointer: '/a', value: 2 })).toBe('{"a": [1, 2]}')
    expect(edit('{"a": 1}', { kind: 'rename', pointer: '/a', key: 'b' })).toBe('{"b": 1}')
    expect(edit('{"a": 1, "b": 2}', { kind: 'remove', pointer: '/a' })).toBe('{"b": 2}')
  })

  it('knows a comma from one in a comment', () => {
    const source = '{\n  "a": 1 /* x, y */,\n  "b": 2 // one, two\n}'
    expect(edit(source, { kind: 'set', pointer: '/c', value: 3 })).toBe(
      '{\n  "a": 1 /* x, y */,\n  "b": 2, // one, two\n  "c": 3\n}'
    )
    expect(edit(source, { kind: 'remove', pointer: '/a' })).toBe('{\n  "b": 2 // one, two\n}')
    expect(edit(source, { kind: 'remove', pointer: '/b' })).toBe(
      '{\n  "a": 1 /* x, y */ // one, two\n}'
    )
    const long = `[1 /* ${',*'.repeat(5000)} */, 2]`
    expect(edit(long, { kind: 'remove', pointer: '/1' })).toBe(long.replace(', 2', ''))
  })

  it('writes everything on the way to a new value', () => {
    expect(JSON.parse(edit('{}', { kind: 'set', pointer: '/a/b/0', value: 1 })!)).toEqual({
      a: { b: [1] }
    })
  })

  it('refuses what does not fit', () => {
    expect(edit('{"a": 1, "b": 2}', { kind: 'rename', pointer: '/a', key: 'b' })).toBeNull()
    expect(edit('{"a": 1}', { kind: 'remove', pointer: '/b' })).toBeNull()
    expect(edit('{"a": 1}', { kind: 'set', pointer: '/a/b', value: 1 })).toBeNull()
    expect(edit('{"a": ', { kind: 'remove', pointer: '/a' })).toBeNull()
  })
})

it('tells whether an edit only changed values', () => {
  const document = new EditorDocument('{"a": 1, "b": [1, 2]}')
  const tape = new Tape(document.text, new Strings())
  const replace = (from: number, to: number, insert: string) => {
    const changes = [{ from, to, insert: document.text.create(insert) }]
    document.edit({ changes })
    tape.update(document.text, changes)
    return tape.damage.isSameShape
  }
  expect(replace(6, 7, '25')).toBe(true)
  expect(tape.value(tape.find('/a'))).toBe(25)
  expect(replace(6, 8, '"x"')).toBe(false)
  expect(replace(2, 3, 'c')).toBe(false)
  expect(tape.find('/a')).toBe(NONE)
})

it('inserts items before an existing value without reprinting it', () => {
  expect(run('[1.00, 3e0]', (tape, edits) => edits.insertBefore(tape.find('/1'), [2, 2.5]))).toBe(
    '[1.00, 2, 2.5, 3e0]'
  )
  expect(
    run('[\n  1.0,\n  3e0,\n]', (tape, edits) => edits.insertBefore(tape.find('/1'), [2]))
  ).toBe('[\n  1.0,\n  2,\n  3e0,\n]')
})

it('keeps final block comments on their list items and leaves a prefix alone', () => {
  const source = '[0, 1, 2 /* A */, 3 /* B */]'
  const moved = move(source, 3, 2)!
  expect(moved).toBe('[0, 1, 3 /* B */, 2 /* A */]')
  expect(run(moved, (tape, edits) => edits.remove(tape.find('/3')))).toBe('[0, 1, 3 /* B */]')
  expect(run(source, (tape, edits) => edits.insertBefore(tape.find('/3'), [4]))).toBe(
    '[0, 1, 2 /* A */, 4, 3 /* B */]'
  )
})

it('carries edited strings with their comments during a move', () => {
  expect(
    run('[0, "a" /* A */, "b"]', (_, edits) =>
      edits.move(0, 1, 2, { replacements: new Map([[1, 'new']]) })
    )
  ).toBe('[0, "b", "new" /* A */]')
})

it('protects comments when inserting beside an item and optionally breaks a line for moves', () => {
  expect(run('[1 /* keep */, 2]', (_, edits) => edits.insertAfter(1, null, 3))).toBe(
    '[1 /* keep */, 3, 2]'
  )
  expect(run('[1 /* keep */]', (_, edits) => edits.append(0, null, 2))).toBe('[1 /* keep */, 2]')
  expect(run('[1, // keep\n 2]', (_, edits) => edits.insertAfter(1, null, 3))).toBe(
    '[1, // keep\n3,\n 2]'
  )
  expect(
    run('[1, // one\n 2, 3]', (_, edits) => edits.move(0, 0, 1, { separateLines: true }))
  ).toBe('[2,\n 1, // one\n  3]')
})
