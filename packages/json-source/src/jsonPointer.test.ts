import { onTexts } from './testing'
import { describe, expect, it } from 'vite-plus/test'
import { blankJsoncComments } from './comments'
import { isPointerWithin, setAtPointer, uniqueKey, valueAtPointer } from './jsonPointer'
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
