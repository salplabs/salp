import { describe, expect, it } from 'vite-plus/test'
import { makeImageData } from '@salplabs/asset-source/imageData'
import { image } from '../test/image'
import { floodFill, paintPixel, rasterizeShape } from './texturePaint'

describe('texture paint rasterization', () => {
  it('rasterizes complete lines and filled rectangles', () => {
    expect(rasterizeShape('line', { x: 0, y: 0 }, { x: 3, y: 2 }, 4, 4)).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 1 },
      { x: 3, y: 2 }
    ])
    expect(rasterizeShape('rectangle', { x: 1, y: 1 }, { x: 2, y: 2 }, 4, 4)).toHaveLength(4)
  })

  it('keeps ellipse pixels inside the requested bounds', () => {
    const points = rasterizeShape('ellipse', { x: 0, y: 0 }, { x: 4, y: 2 }, 5, 3)
    expect(points).toContainEqual({ x: 2, y: 1 })
    expect(points.every(({ x, y }) => x >= 0 && x <= 4 && y >= 0 && y <= 2)).toBe(true)
  })

  it('composites semi-transparent strokes and replaces opaque ones', () => {
    const data = image(1, 1, [10, 20, 30, 255])
    paintPixel(data, 0, 0, [255, 0, 0, 128])
    expect(data.data[0]).toBeGreaterThan(10)
    expect(data.data[0]).toBeLessThan(255)
    expect(data.data[3]).toBe(255)
    paintPixel(data, 0, 0, [0, 255, 0, 255])
    expect(Array.from(data.data)).toEqual([0, 255, 0, 255])
    expect(paintPixel(data, 0, 0, [1, 2, 3, 0])).toBe(false)
    expect(Array.from(data.data)).toEqual([0, 255, 0, 255])
    const locked = image(1, 1, [10, 20, 30, 128])
    paintPixel(locked, 0, 0, [0, 255, 0, 255], true)
    expect(Array.from(locked.data)).toEqual([0, 255, 0, 128])
    const empty = makeImageData(1, 1)
    expect(paintPixel(empty, 0, 0, [1, 2, 3, 255], true)).toBe(false)
  })

  it('flood-fills only the allowed connected region', () => {
    const data = image(2, 2, [0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255])
    floodFill(data, 0, 0, [255, 0, 0, 255], { canPaint: (x, y) => !(x === 1 && y === 1) })
    expect(Array.from(data.data)).toEqual([
      255, 0, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255
    ])
  })
})
