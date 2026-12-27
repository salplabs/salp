import { describe, expect, it } from 'vite-plus/test'
import { normalizeRect, pointInRect, selectionMask, type PixelRect } from './pixelRegion'

describe('normalizeRect', () => {
  it('normalizes drag coordinates and clamps to canvas', () => {
    expect(normalizeRect(3, 5, 1, 2, 8, 8)).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    expect(normalizeRect(-2, -2, 1, 1, 4, 4)).toEqual({ x: 0, y: 0, width: 2, height: 2 })
  })

  it('returns null for empty rects', () => {
    expect(normalizeRect(10, 10, 10, 10, 4, 4)).toBeNull()
  })
})

describe('pointInRect', () => {
  it('hit-tests selection bounds', () => {
    const rect: PixelRect = { x: 1, y: 1, width: 2, height: 2 }
    expect(pointInRect(1, 1, rect)).toBe(true)
    expect(pointInRect(2, 2, rect)).toBe(true)
    expect(pointInRect(3, 3, rect)).toBe(false)
    expect(pointInRect(0, 1, rect)).toBe(false)
  })
})

describe('selectionMask', () => {
  it('deduplicates overlapping pixels and keeps neighboring regions joined', () => {
    const regions = [
      { x: 0, y: 0, width: 2, height: 2 },
      { x: 1, y: 1, width: 2, height: 2 },
      { x: 2, y: 0, width: 1, height: 1 }
    ]
    const mask = selectionMask(4, 3, regions)
    expect([...mask]).toEqual([1, 1, 1, 0, 1, 1, 1, 0, 0, 1, 1, 0])
  })

  it('positions overlapping regions relative to the mask origin', () => {
    const regions = [
      { x: 1000, y: 1200, width: 3, height: 2 },
      { x: 1002, y: 1200, width: 2, height: 2 }
    ]
    expect(selectionMask(4, 2, regions, 1000, 1200)).toEqual(new Uint8Array(8).fill(1))
  })
})
