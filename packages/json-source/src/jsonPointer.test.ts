import { write } from './jsonEdit'
import { onTexts } from './testing'
import { describe, expect, it } from 'vite-plus/test'
import { blankJsoncComments } from './comments'
import {
  isPointerWithin,
  pointerSegments,
  setAtPointer,
  uniqueKey,
  valueAtPointer
} from './jsonPointer'
import * as sourceEdits from './sourceEdits'

const { jsoncNodeValue } = onTexts(sourceEdits)

describe('valueAtPointer', () => {
  const root = { a: { 'b/c': [1, { '~d': 'x' }] } }

  it('follows escaped object keys and array indices', () => {
    expect(valueAtPointer(root, '')).toBe(root)
    expect(valueAtPointer(root, '/a/b~1c/0')).toBe(1)
    expect(valueAtPointer(root, '/a/b~1c/1/~0d')).toBe('x')
  })

  it('is undefined for missing paths and inherited properties', () => {
    expect(valueAtPointer(root, '/a/missing/deeper')).toBeUndefined()
    expect(valueAtPointer(root, '/a/constructor')).toBeUndefined()
    expect(valueAtPointer(1, '/a')).toBeUndefined()
  })
})

describe('setAtPointer', () => {
  it('sets values and creates the objects on the way there', () => {
    const root = { list: [1, 2] }
    expect(setAtPointer(root, '/a/b~1c', 1)).toBe(true)
    expect(setAtPointer(root, '/list/2', 3)).toBe(true)
    expect(root).toEqual({ list: [1, 2, 3], a: { 'b/c': 1 } })
  })

  it('removes members and items, and nothing that is not there', () => {
    const root = { list: [1, 2, 3], a: 1 }
    for (const pointer of ['/list/1', '/a', '/missing/deeper'])
      expect(setAtPointer(root, pointer, undefined)).toBe(true)
    expect(root).toEqual({ list: [1, 3] })
  })

  it('writes __proto__ as an own property', () => {
    const root = {}
    expect(setAtPointer(root, '/__proto__/x', 7)).toBe(true)
    expect(Object.getPrototypeOf(root)).toBe(Object.prototype)
    expect(valueAtPointer(root, '/__proto__/x')).toBe(7)
  })

  it('refuses a place that does not exist', () => {
    const root = { list: [1], text: 'x', none: null }
    for (const pointer of ['', '/list/5', '/list/name', '/text/a', '/none/a', '/list/5/a'])
      expect(setAtPointer(root, pointer, 1)).toBe(false)
    expect(root).toEqual({ list: [1], text: 'x', none: null })
  })
})

describe('isPointerWithin', () => {
  it('matches the scope and its descendants only', () => {
    expect(isPointerWithin('/a', '/a')).toBe(true)
    expect(isPointerWithin('/a/b', '/a')).toBe(true)
    expect(isPointerWithin('/ab', '/a')).toBe(false)
  })
})

describe('uniqueKey', () => {
  it('keeps a free key and numbers a taken one', () => {
    const taken = new Set(['pig', 'pig_2'])
    const numbered = (attempt: number) => `_${attempt + 1}`
    expect(uniqueKey('cow', key => taken.has(key), numbered)).toBe('cow')
    expect(uniqueKey('pig', key => taken.has(key), numbered)).toBe('pig_3')
  })
})

describe('blankJsoncComments', () => {
  it('blanks comments while keeping offsets and newlines', () => {
    const source = '{\n  // note\n  "a": /* inline */ "x // not a comment"\n}'
    const blanked = blankJsoncComments(source)
    expect(blanked).toHaveLength(source.length)
    expect(blanked.split('\n')).toHaveLength(source.split('\n').length)
    expect(blanked).not.toContain('note')
    expect(blanked).not.toContain('inline')
    expect(JSON.parse(blanked)).toEqual({ a: 'x // not a comment' })
    expect(jsoncNodeValue(blanked, '/a')).toBe('x // not a comment')
  })
})
describe('writing a path', () => {
  it.each([
    ['{}', '/a/0', '{"a":[7]}'],
    ['{}', '/a/2', null],
    ['{"a":[]}', '/a/3', null],
    ['{"a":[1]}', '/a/1/0/b~1c', '{"a":[1,[{"b/c":7}]]}'],
    ['{"a":[1]}', '/a/0', '{"a":[7]}'],
    ['{"a":{}}', '/a/3', '{"a":{"3":7}}'],
    ['{"a":[]}', '/a/name', null],
    ['{"a":1}', '/a/0', null]
  ] as const)('sets %s at %s', (source, pointer, result) => {
    const root = JSON.parse(source)
    const expected = JSON.parse(result ?? source)
    expect(setAtPointer(root, pointer, 7)).toBe(result !== null)
    expect(root).toStrictEqual(expected)
    const file = new sourceEdits.Jsonc(source)
    const changed = file.change((tape, edits) =>
      write(tape, edits, { kind: 'set', pointer, value: 7 })
    )
    const path = pointerSegments(pointer).map(name => (/^\d+$/.test(name) ? Number(name) : name))
    const set = () => sourceEdits.setJsoncPath(file, path, 7)
    if (result === null) {
      expect(changed).toBeNull()
      expect(set).toThrow('Could not write')
    } else {
      expect(JSON.parse(changed!.source)).toStrictEqual(expected)
      expect(JSON.parse(set().source)).toStrictEqual(expected)
    }
  })
})

it.each(['a', '/~', '/a/~2'])(
  'rejects malformed pointers without creating duplicate keys (%s)',
  pointer => {
    const file = new sourceEdits.Jsonc('{"~":1,"a":{"~2":2}}')
    const root = JSON.parse(file.source)
    expect(valueAtPointer(root, pointer)).toBeUndefined()
    expect(setAtPointer(root, pointer, 3)).toBe(false)
    expect(root).toEqual(JSON.parse(file.source))
    expect(
      file.change((tape, edits) => write(tape, edits, { kind: 'set', pointer, value: 3 }))
    ).toBeNull()
  }
)
