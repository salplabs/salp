import { describe, expect, it } from 'vite-plus/test'
import {
  applyFormEditToSource,
  applyFormEditToValue,
  applyFormEditToFrozenValue,
  formEditTarget
} from './formEdits'

const source = `{
  // keep me
  "a": { "b": 1 },
  "list": [1, 2, 3]
}
`

describe('form edits on JSONC source', () => {
  it('replaces values and creates missing parents without dropping comments', () => {
    const replaced = applyFormEditToSource(source, { kind: 'set', pointer: '/a/b', value: 2 })!
    expect(replaced).toContain('// keep me')
    expect(JSON.parse(replaced.replace(/\/\/.*$/m, ''))).toMatchObject({ a: { b: 2 } })
    const created = applyFormEditToSource(source, { kind: 'set', pointer: '/x/y/z', value: true })!
    expect(JSON.parse(created.replace(/\/\/.*$/m, ''))).toMatchObject({ x: { y: { z: true } } })
  })

  it.each(['/list/name', '/list/name/child'])('refuses to replace an array to set %s', pointer => {
    expect(applyFormEditToSource(source, { kind: 'set', pointer, value: 'x' })).toBeNull()
  })

  it('appends, moves, renames and removes', () => {
    const strip = (text: string) => JSON.parse(text.replace(/\/\/.*$/m, ''))
    expect(
      strip(applyFormEditToSource(source, { kind: 'append', pointer: '/list', value: 4 })!).list
    ).toEqual([1, 2, 3, 4])
    expect(
      strip(applyFormEditToSource(source, { kind: 'append', pointer: '/fresh', value: 'x' })!).fresh
    ).toEqual(['x'])
    expect(
      strip(applyFormEditToSource(source, { kind: 'move', pointer: '/list/0', delta: 1 })!).list
    ).toEqual([2, 1, 3])
    expect(
      Object.keys(
        strip(applyFormEditToSource(source, { kind: 'rename', pointer: '/a', key: 'c' })!)
      )
    ).toEqual(['c', 'list'])
    expect(
      strip(applyFormEditToSource(source, { kind: 'remove', pointer: '/list/1' })!).list
    ).toEqual([1, 3])
    expect(applyFormEditToSource(source, { kind: 'rename', pointer: '/a', key: 'list' })).toBeNull()
    // Object properties reorder too, keeping comments in place.
    const moved = applyFormEditToSource(source, { kind: 'move', pointer: '/list', delta: -1 })!
    expect(Object.keys(strip(moved))).toEqual(['list', 'a'])
    expect(moved).toContain('// keep me')
    expect(
      Object.keys(
        strip(
          applyFormEditToSource(source, {
            kind: 'reorder',
            pointer: '/a',
            target: '/list',
            placement: 'after'
          })!
        )
      )
    ).toEqual(['list', 'a'])
    expect(
      strip(
        applyFormEditToSource(source, {
          kind: 'reorder',
          pointer: '/list/2',
          target: '/list/0',
          placement: 'before'
        })!
      ).list
    ).toEqual([3, 1, 2])
  })
})

describe('form edits on values', () => {
  it('applies every edit immutably', () => {
    const value = { a: { b: 1 }, list: [1, 2] }
    expect(applyFormEditToValue(value, { kind: 'set', pointer: '/a/c', value: 3 })).toEqual({
      a: { b: 1, c: 3 },
      list: [1, 2]
    })
    expect(applyFormEditToValue(value, { kind: 'set', pointer: '/n/m', value: 1 })).toMatchObject({
      n: { m: 1 }
    })
    expect(
      applyFormEditToValue(value, { kind: 'append', pointer: '/list', value: 3 })
    ).toMatchObject({ list: [1, 2, 3] })
    expect(
      applyFormEditToValue(value, { kind: 'move', pointer: '/list/1', delta: -1 })
    ).toMatchObject({ list: [2, 1] })
    expect(
      Object.keys(
        applyFormEditToValue(value, { kind: 'move', pointer: '/list', delta: -1 }) as object
      )
    ).toEqual(['list', 'a'])
    expect(
      Object.keys(
        applyFormEditToValue(
          { a: 1, b: 2, c: 3 },
          { kind: 'reorder', pointer: '/c', target: '/a', placement: 'before' }
        ) as object
      )
    ).toEqual(['c', 'a', 'b'])
    expect(
      applyFormEditToValue(
        { l: [1, 2, 3] },
        { kind: 'reorder', pointer: '/l/0', target: '/l/2', placement: 'after' }
      )
    ).toEqual({ l: [2, 3, 1] })
    expect(
      Object.keys(
        applyFormEditToValue(value, { kind: 'rename', pointer: '/a', key: 'z' }) as object
      )
    ).toEqual(['z', 'list'])
    expect(applyFormEditToValue(value, { kind: 'remove', pointer: '/a/b' })).toEqual({
      a: {},
      list: [1, 2]
    })
    expect(applyFormEditToValue(value, { kind: 'remove', pointer: '/missing' })).toBeNull()
    expect(value).toEqual({ a: { b: 1 }, list: [1, 2] })
  })

  it('reports the pointer a gesture selects', () => {
    expect(formEditTarget({ kind: 'rename', pointer: '/a/b', key: 'c/d' })).toBe('/a/c~1d')
    expect(formEditTarget({ kind: 'move', pointer: '/list/2', delta: -1 })).toBe('/list/1')
    expect(formEditTarget({ kind: 'move', pointer: '/map/2', delta: -1 }, { 2: true })).toBe(
      '/map/2'
    )
    expect(
      formEditTarget(
        { kind: 'reorder', pointer: '/list/0', target: '/list/2', placement: 'after' },
        [1, 2, 3]
      )
    ).toBe('/list/2')
    expect(formEditTarget({ kind: 'append', pointer: '/list', value: 1 }, [1, 2])).toBe('/list/2')
  })
})

describe('edits of owned frozen JSON projections', () => {
  function freeze<T>(value: T): T {
    if (value && typeof value === 'object') {
      Object.freeze(value)
      for (const child of Object.values(value)) if (!Object.isFrozen(child)) freeze(child)
    }
    return value
  }

  it('copies target ancestors and inserted payloads while borrowing only immutable branches', () => {
    const value = freeze({ target: { health: 20 }, untouched: { tags: ['a', 'b'] } })
    const payload = { nested: [1, 2] }
    const next = applyFormEditToFrozenValue(value, {
      kind: 'set',
      pointer: '/target/new',
      value: payload
    }) as typeof value & { target: { new: typeof payload } }
    expect(next).not.toBe(value)
    expect(next.target).not.toBe(value.target)
    expect(next.untouched).toBe(value.untouched)
    expect(next.target.new).not.toBe(payload)
    next.target.new.nested[0] = 3
    expect(payload.nested).toEqual([1, 2])
    expect(value.target).toEqual({ health: 20 })
    const independent = applyFormEditToValue(value, {
      kind: 'set',
      pointer: '/target/health',
      value: 21
    }) as typeof value
    independent.untouched.tags.push('private')
    expect(value.untouched.tags).toEqual(['a', 'b'])
    expect(() => {
      next.untouched.tags.push('c')
    }).toThrow(TypeError)
    expect(() =>
      applyFormEditToFrozenValue({ mutable: true }, { kind: 'remove', pointer: '/mutable' })
    ).toThrow(TypeError)
  })

  it('matches complete-copy values, key order and refusals across every gesture', () => {
    const value = freeze({ a: { b: 1 }, list: [{ x: 1 }, { x: 2 }], missing: null })
    const edits: Parameters<typeof applyFormEditToValue>[1][] = [
      { kind: 'set', pointer: '/a/b', value: 5 },
      { kind: 'set', pointer: '/list/0/x', value: 5 },
      { kind: 'remove', pointer: '/list/0/x' },
      { kind: 'rename', pointer: '/list/0/x', key: 'value' },
      { kind: 'set', pointer: '/missing/new/value', value: true },
      { kind: 'append', pointer: '/list', value: { x: 3 } },
      { kind: 'remove', pointer: '/list/0' },
      { kind: 'rename', pointer: '/a', key: 'renamed' },
      { kind: 'rename', pointer: '/a', key: 'list' },
      { kind: 'move', pointer: '/a', delta: 1 },
      { kind: 'move', pointer: '/list/0', delta: 1 },
      { kind: 'reorder', pointer: '/list/1', target: '/list/0', placement: 'before' },
      { kind: 'reorder', pointer: '/list', target: '/a', placement: 'before' },
      { kind: 'remove', pointer: '/absent' },
      { kind: 'set', pointer: '/list/4', value: 5 }
    ]
    for (const edit of edits) {
      const before = JSON.stringify(value)
      const expected = applyFormEditToValue(value, edit)
      const actual = applyFormEditToFrozenValue(value, edit)
      expect(JSON.stringify(actual), JSON.stringify(edit)).toBe(JSON.stringify(expected))
      expect(JSON.stringify(value)).toBe(before)
    }
    const list = freeze([{ x: 1 }])
    expect(
      applyFormEditToFrozenValue(list, { kind: 'append', pointer: '', value: { x: 2 } })
    ).toEqual([{ x: 1 }, { x: 2 }])
  })
})

it('edits prototype-named JSON keys as independent own data properties', () => {
  for (const apply of [applyFormEditToValue, applyFormEditToFrozenValue]) {
    const value = Object.freeze(JSON.parse('{"a":1}'))
    const created = apply(value, {
      kind: 'set',
      pointer: '/__proto__/salpReview',
      value: true
    }) as Record<string, unknown>
    expect(Object.keys(created)).toEqual(['a', '__proto__'])
    expect(Object.getPrototypeOf(created)).toBe(Object.prototype)
    expect(Object.hasOwn(Object.prototype, 'salpReview')).toBe(false)
    expect(JSON.stringify(created)).toBe('{"a":1,"__proto__":{"salpReview":true}}')
    const renamed = apply(value, { kind: 'rename', pointer: '/a', key: '__proto__' })
    expect(JSON.stringify(renamed)).toBe('{"__proto__":1}')
    const constructed = apply(value, { kind: 'set', pointer: '/constructor/value', value: 2 })
    expect(JSON.stringify(constructed)).toBe('{"a":1,"constructor":{"value":2}}')
    expect(JSON.stringify(value)).toBe('{"a":1}')
  }
})

it.each(['/list/-1', '/list/01', '/list/1.0', '/list/', '/list/3/x', '/list/name/x'])(
  'rejects invalid array traversal at %s in mutable and frozen drafts',
  pointer => {
    const value = Object.freeze({ list: Object.freeze([1]) })
    const edit = { kind: 'set' as const, pointer, value: true }
    expect.soft(applyFormEditToValue(value, edit)).toBeNull()
    expect(applyFormEditToFrozenValue(value, edit)).toBeNull()
  }
)

it('rejects invalid array indices for append and remove', () => {
  const value = { list: [1] }
  expect
    .soft(applyFormEditToValue(value, { kind: 'append', pointer: '/list/-1', value: true }))
    .toBeNull()
  expect(applyFormEditToValue(value, { kind: 'remove', pointer: '/list/00' })).toBeNull()
})

it('allows a new object at the next array position only with a canonical index', () => {
  const value = { list: [1] }
  const edit = { kind: 'set' as const, pointer: '/list/1/x', value: true }
  expect(applyFormEditToValue(value, edit)).toEqual({ list: [1, { x: true }] })
  expect(JSON.parse(applyFormEditToSource(JSON.stringify(value), edit)!)).toEqual({
    list: [1, { x: true }]
  })
  expect(applyFormEditToSource(JSON.stringify(value), { ...edit, pointer: '/list/01' })).toBeNull()
})
