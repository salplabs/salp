import { describe, expect, it } from 'vite-plus/test'
import { jsonEquals } from './jsonEquals'

describe('jsonEquals', () => {
  it('matches stringify semantics for primitives', () => {
    expect(jsonEquals(1, 1)).toBe(true)
    expect(jsonEquals('a', 'a')).toBe(true)
    expect(jsonEquals(null, null)).toBe(true)
    expect(jsonEquals(1, 2)).toBe(false)
    expect(jsonEquals('1', 1)).toBe(false)
    expect(jsonEquals(null, undefined)).toBe(false)
    expect(jsonEquals(0, -0)).toBe(true)
  })

  it('treats two NaN values as equal like JSON.stringify', () => {
    expect(jsonEquals(Number.NaN, Number.NaN)).toBe(true)
    expect(jsonEquals(Number.NaN, 1)).toBe(false)
  })

  it('compares arrays element-wise', () => {
    expect(jsonEquals([1, [2, 3]], [1, [2, 3]])).toBe(true)
    expect(jsonEquals([1, 2], [1, 2, 3])).toBe(false)
    expect(jsonEquals([1, 2], [2, 1])).toBe(false)
    expect(jsonEquals([], [])).toBe(true)
  })

  it('ignores explicitly undefined properties like JSON.stringify', () => {
    expect(jsonEquals({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(jsonEquals({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(jsonEquals({ a: 1, b: null }, { a: 1 })).toBe(false)
  })

  it('is key-order-sensitive for objects', () => {
    expect(jsonEquals({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } })).toBe(true)
    expect(jsonEquals({ a: 1 }, { b: 1 })).toBe(false)
    expect(jsonEquals({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false)
  })

  it('rejects mismatched container types', () => {
    expect(jsonEquals([1, 2], { 0: 1, length: 2 })).toBe(false)
    expect(jsonEquals({}, [])).toBe(false)
    expect(jsonEquals(new Date(0), new Date(0))).toBe(false)
    expect(jsonEquals(new Date(0), {})).toBe(false)
    const sameDate = new Date(0)
    expect(jsonEquals(sameDate, sameDate)).toBe(true)
  })

  it('handles nested mixed structures', () => {
    const clip = {
      animation: {
        animation_length: 2,
        bones: {
          body: { rotation: ['math.sin(query.anim_time)', 0, 0] },
          head: { position: { 0.5: [0, 1, 0] } }
        }
      }
    }
    const clone = JSON.parse(JSON.stringify(clip))
    expect(jsonEquals(clip, clone)).toBe(true)
    clone.animation.bones.head.position['0.5'][1] = 2
    expect(jsonEquals(clip, clone)).toBe(false)
  })
})
