import { describe, expect, it } from 'vite-plus/test'
import type { Rgba } from './color'
import { floodFill, paintPixel, type FloodFillOptions } from './texturePaint'

function oracle(image: ImageData, x: number, y: number, rgba: Rgba, options: FloodFillOptions) {
  const { width, height, data } = image
  const seed = (y * width + x) * 4
  if (
    !options.tolerance &&
    options.contiguous !== false &&
    rgba.every((v, i) => data[seed + i] === v)
  )
    return null
  if (options.canPaint && !options.canPaint(x, y)) return null
  const color = Array.from(data.subarray(seed, seed + 4))
  const tolerance = Math.max(0, Math.min(255, Math.round(options.tolerance ?? 0)))
  const matches = (index: number) =>
    color.every((v, c) => Math.abs(data[index * 4 + c]! - v) <= tolerance) &&
    (!options.canPaint || options.canPaint(index % width, Math.floor(index / width)))
  const mask = new Uint8Array(width * height)
  if (options.contiguous === false) {
    for (let index = 0; index < mask.length; index++) if (matches(index)) mask[index] = 1
  } else {
    const queue = [y * width + x]
    for (let head = 0; head < queue.length; head++) {
      const index = queue[head]!
      if (mask[index] || !matches(index)) continue
      mask[index] = 1
      const px = index % width
      if (px > 0) queue.push(index - 1)
      if (px + 1 < width) queue.push(index + 1)
      if (index >= width) queue.push(index - width)
      if (index + width < mask.length) queue.push(index + width)
    }
  }
  let left = width,
    right = -1,
    top = height,
    bottom = -1
  for (let index = 0; index < mask.length; index++) {
    if (!mask[index]) continue
    const px = index % width,
      py = Math.floor(index / width)
    if (options.dither && (px + py) & 1) continue
    if (!paintPixel(image, px, py, rgba, options.lockAlpha)) continue
    left = Math.min(left, px)
    right = Math.max(right, px)
    top = Math.min(top, py)
    bottom = Math.max(bottom, py)
  }
  return right < left
    ? null
    : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
}

function image(width: number, height: number): ImageData {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) } as ImageData
}

describe('flood fill row coverage', () => {
  it('matches an independent pixel traversal across fragmented, tolerant and restricted regions', () => {
    let random = 2391
    const next = () => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      return random
    }
    const colors = [
      [30, 40, 50, 255],
      [34, 42, 53, 128],
      [180, 40, 80, 255],
      [30, 40, 50, 0]
    ]
    for (let trial = 0; trial < 160; trial++) {
      // Exercise both the tiny-texture scan and retained coverage paths.
      const extra = trial % 2 ? 32 : 0
      const source = image(extra + 1 + (next() % 19), extra + 1 + (next() % 17))
      for (let i = 0; i < source.data.length; i += 4)
        source.data.set(colors[(next() >>> 16) % colors.length]!, i)
      const x = next() % source.width,
        y = next() % source.height
      const options: FloodFillOptions = {
        tolerance: trial % 3 === 0 ? 140 : trial % 3 === 1 ? 8 : 0,
        contiguous: trial % 5 !== 0,
        lockAlpha: trial % 2 === 0,
        dither: trial % 4 === 0,
        canPaint: trial % 3 === 0 ? (px, py) => (px + py) % 7 !== 3 : undefined
      }
      const rgba: Rgba = trial % 2 ? [200, 50, 120, 180] : [30, 40, 50, 255]
      const expected = { ...source, data: source.data.slice() } as ImageData
      const dirty = oracle(expected, x, y, rgba, options)
      expect(floodFill(source, x, y, rgba, options), `trial ${trial}`).toEqual(dirty)
      expect(source.data, `trial ${trial}`).toEqual(expected.data)
    }
  })

  it('merges separated runs in one row while preserving holes and untouched atlas rows', () => {
    const source = image(64, 64)
    source.data.fill(255)
    for (const [x, y] of [
      [10, 10],
      [11, 10],
      [12, 10],
      [10, 11],
      [12, 11],
      [10, 12],
      [11, 12],
      [12, 12]
    ]) {
      source.data.set([0, 0, 0, 255], (y! * 64 + x!) * 4)
    }
    expect(floodFill(source, 10, 10, [10, 20, 30, 255])).toEqual({
      x: 10,
      y: 10,
      width: 3,
      height: 3
    })
    expect(Array.from(source.data.subarray((11 * 64 + 11) * 4, (11 * 64 + 12) * 4))).toEqual([
      255, 255, 255, 255
    ])
    expect(source.data[0]).toBe(255)
  })

  it('finishes all editable-area discovery before writing pixels', () => {
    const source = image(16, 16)
    let calls = 0
    floodFill(source, 4, 4, [255, 0, 0, 255], {
      canPaint: (x, y) => {
        calls++
        expect(source.data.some(value => value !== 0)).toBe(false)
        return x >= 4 && x < 8 && y >= 4 && y < 8
      }
    })
    expect(calls).toBeGreaterThan(16)
    expect(source.data[(4 * 16 + 4) * 4]).toBe(255)
  })
})
