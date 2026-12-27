import { describe, expect, it } from 'vite-plus/test'
import { blankJsoncComments, jsoncNodeValue, uniqueJsoncObjectKey } from './jsoncSourceEdit'
import { isPointerWithin, uniqueKey, valueAtPointer } from './jsonPointer'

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

  it('backs uniqueJsoncObjectKey', () => {
    const source = '{ "a": 1, "a_copy": 2, "a_copy2": 3 }'
    expect(uniqueJsoncObjectKey(source, '', 'b')).toBe('b')
    expect(uniqueJsoncObjectKey(source, '', 'a')).toBe('a_copy3')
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
