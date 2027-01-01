import { describe, expect, it } from 'vitest'
import { adjacentStudioTime, studioGraphNudge, studioLiteralNumber } from './studioInteractions'

describe('shared studio interaction rules', () => {
  it('navigates sorted unique times and wraps at either end', () => {
    expect(adjacentStudioTime([2, 1, 1, NaN], 2, 'next')).toBe(1)
    expect(adjacentStudioTime([1, 2], 1, 'previous')).toBe(2)
    expect(adjacentStudioTime([], 0, 'next')).toBeNull()
  })
  it('applies the same coarse and fine precision to graph nudges', () => {
    expect(studioGraphNudge({ key: 'ArrowUp', shiftKey: true, altKey: false })).toEqual({
      axis: 'value',
      delta: 1
    })
    expect(
      studioGraphNudge({ key: 'ArrowRight', shiftKey: false, altKey: true })?.delta
    ).toBeCloseTo(0.001)
  })
  it('distinguishes numeric literals from authored expressions', () => {
    expect(studioLiteralNumber('1e-2')).toBe(0.01)
    expect(studioLiteralNumber('variable.x + 1')).toBeNull()
    expect(studioLiteralNumber('')).toBeNull()
    expect(studioLiteralNumber(null)).toBeNull()
  })
})
