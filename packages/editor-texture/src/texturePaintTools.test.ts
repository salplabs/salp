import { describe, expect, it } from 'vite-plus/test'
import {
  brushFootprint,
  type FloodFillOptions,
  constrainShapeEnd,
  floodFill,
  PixelPerfectStroke,
  rasterizeShape
} from './texturePaint'
import { makeImageData } from '@salpland/asset-source/imageData'

function grid(rows: string[]): ImageData {
  // '#' = opaque black, '.' = transparent, 'w' = opaque white, 'g' = near-white
  const colors: Record<string, number[]> = {
    '#': [0, 0, 0, 255],
    '.': [0, 0, 0, 0],
    w: [255, 255, 255, 255],
    g: [250, 250, 250, 255]
  }
  const data = makeImageData(rows[0]!.length, rows.length)
  rows.forEach((row, y) =>
    [...row].forEach((cell, x) => data.data.set(colors[cell]!, (y * data.width + x) * 4))
  )
  return data
}

function maskRows(mask: Uint8Array, width: number): string[] {
  const rows: string[] = []
  for (let y = 0; y < mask.length / width; y++) {
    rows.push(
      Array.from(mask.subarray(y * width, (y + 1) * width), value => (value ? 'x' : '.')).join('')
    )
  }
  return rows
}

describe('color matching and fills', () => {
  function filledRows(y: number, options?: FloodFillOptions) {
    const data = grid(['ww#ww', 'ww#ww', '#####', 'wg#ww'])
    floodFill(data, 0, y, [255, 0, 0, 255], options)
    return redRows(data)
  }

  function redRows(data: ImageData) {
    const mask = new Uint8Array(data.width * data.height)
    for (let i = 0; i < mask.length; i++) {
      mask[i] = data.data[i * 4] === 255 && data.data[i * 4 + 1] === 0 ? 1 : 0
    }
    return maskRows(mask, data.width)
  }

  it('matches the contiguous region only by default', () => {
    expect(filledRows(0)).toEqual(['xx...', 'xx...', '.....', '.....'])
  })

  it('matches every same-colored texel in global mode and honors tolerance', () => {
    expect(filledRows(0, { contiguous: false })).toEqual(['xx.xx', 'xx.xx', '.....', 'x..xx'])
    expect(filledRows(3, { tolerance: 8 })[3]).toBe('xx...')
  })

  it('fills a large open canvas and reports dirty bounds', () => {
    const data = makeImageData(512, 512)
    const dirty = floodFill(data, 10, 10, [255, 0, 0, 255])
    expect(dirty).toEqual({ x: 0, y: 0, width: 512, height: 512 })
    expect(data.data[(511 * 512 + 511) * 4]).toBe(255)
    expect(floodFill(data, 0, 0, [255, 0, 0, 255])).toBeNull()
  })

  it.each([0, 1])('dithers a contiguous region from seed x=%i', x => {
    const data = makeImageData(4, 4)
    expect(floodFill(data, x, 0, [255, 0, 0, 255], { dither: true })).toEqual({
      x: 0,
      y: 0,
      width: 4,
      height: 4
    })
    expect(
      maskRows(new Uint8Array(Array.from(data.data).filter((_, index) => index % 4 === 3)), 4)
    ).toEqual(['x.x.', '.x.x', 'x.x.', '.x.x'])
  })

  it.each([true, false])(
    'keeps dithered fills within editable bounds (contiguous=%s)',
    contiguous => {
      const data = grid(['ww#ww', 'ww#ww', 'ww#ww', 'ww#ww'])
      floodFill(data, 1, 0, [255, 0, 0, 255], {
        dither: true,
        contiguous,
        canPaint: (_x, y) => y < 2
      })
      expect(redRows(data)).toEqual(
        contiguous ? ['x....', '.x...', '.....', '.....'] : ['x...x', '.x.x.', '.....', '.....']
      )
    }
  )
})

describe('shape rasterization', () => {
  function shapeRows(
    points: Array<{ x: number; y: number }>,
    width: number,
    height: number
  ): string[] {
    const mask = new Uint8Array(width * height)
    for (const point of points) mask[point.y * width + point.x] = 1
    return maskRows(mask, width)
  }

  it('draws rectangle outlines without filling the interior', () => {
    expect(
      shapeRows(
        rasterizeShape('rectangle', { x: 0, y: 0 }, { x: 3, y: 2 }, 4, 3, { filled: false }),
        4,
        3
      )
    ).toEqual(['xxxx', 'x..x', 'xxxx'])
  })

  it('draws ellipse outlines that touch every bounding edge', () => {
    const rows = shapeRows(
      rasterizeShape('ellipse', { x: 0, y: 0 }, { x: 6, y: 6 }, 7, 7, { filled: false }),
      7,
      7
    )
    expect(rows.every(row => row.includes('x'))).toBe(true)
    expect(rows[3]![3]).toBe('.')
    expect(rows[3]![0]).toBe('x')
    expect(rows[3]![6]).toBe('x')
  })

  it('snaps constrained lines to clean pixel-art angles', () => {
    expect(constrainShapeEnd('line', { x: 0, y: 0 }, { x: 9, y: 1 })).toEqual({ x: 9, y: 0 })
    expect(constrainShapeEnd('line', { x: 0, y: 0 }, { x: 5, y: 6 })).toEqual({ x: 6, y: 6 })
    const twoToOne = constrainShapeEnd('line', { x: 0, y: 0 }, { x: 7, y: 4 })
    const points = rasterizeShape('line', { x: 0, y: 0 }, twoToOne, 16, 16)
    // Every row of a clean 2:1 line is exactly two texels long.
    const perRow = new Map<number, number>()
    for (const point of points) perRow.set(point.y, (perRow.get(point.y) ?? 0) + 1)
    expect([...perRow.values()].every(count => count === 2)).toBe(true)
    expect(constrainShapeEnd('rectangle', { x: 2, y: 2 }, { x: 5, y: 0 })).toEqual({ x: 5, y: -1 })
  })
})

describe('brush footprints and pixel-perfect strokes', () => {
  it('covers exactly size×size texels for square brushes', () => {
    expect(brushFootprint(1)).toEqual([{ x: 0, y: 0 }])
    expect(brushFootprint(2)).toHaveLength(4)
    expect(brushFootprint(3)).toHaveLength(9)
    expect(brushFootprint(4, 'circle').length).toBeLessThan(16)
  })

  it('reports L-shaped corners for restoration', () => {
    const stroke = new PixelPerfectStroke()
    expect(stroke.push({ x: 0, y: 0 })).toBeNull()
    expect(stroke.push({ x: 1, y: 0 })).toBeNull()
    expect(stroke.push({ x: 1, y: 1 })).toEqual({ x: 1, y: 0 })
    expect(stroke.push({ x: 1, y: 1 })).toBeNull()
    expect(stroke.push({ x: 2, y: 2 })).toBeNull()
  })

  it('keeps corners another point of the stroke covers', () => {
    const stroke = new PixelPerfectStroke()
    const path = [
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [4, 1],
      [4, 2],
      [3, 2],
      [2, 2],
      [1, 2],
      [1, 1],
      [1, 0]
    ]
    for (const [x, y] of path) stroke.push({ x: x!, y: y! })
    // (1, 0) is an L corner now, but the first pass along row 0 painted it.
    expect(stroke.push({ x: 2, y: 0 })).toBeNull()
    expect(stroke.covers({ x: 1, y: 0 })).toBe(true)
  })
})
