import { describe, expect, it } from 'vite-plus/test'
import { makeImageData } from '@salplabs/asset-source/imageData'
import { paintPixel } from '../texturePaint'
import {
  blendPixel,
  packedToHex,
  packHex,
  packRgba,
  pixelView,
  unpackRgba,
  type BlendMode
} from './packedColor'
import { seededRandom } from './testImages'

describe('packed colors', () => {
  it('matches the byte order of RGBA buffers', () => {
    const bytes = new Uint8ClampedArray([1, 2, 3, 4, 250, 251, 252, 253])
    const pixels = pixelView(bytes)
    expect(pixels[0]).toBe(packRgba(1, 2, 3, 4))
    expect(unpackRgba(pixels[1]!)).toEqual([250, 251, 252, 253])
  })

  it('copies a misaligned buffer instead of failing', () => {
    const bytes = new Uint8Array(9).subarray(1)
    bytes.set([9, 8, 7, 6])
    expect(unpackRgba(pixelView(bytes)[0]!)).toEqual([9, 8, 7, 6])
  })

  it('reads and writes hex', () => {
    expect(packHex('#ff8000')).toBe(packRgba(255, 128, 0, 255))
    expect(packHex('ff800080')).toBe(packRgba(255, 128, 0, 128))
    expect(packHex('#nothex')).toBeNull()
    expect(packedToHex(packRgba(255, 128, 0))).toBe('#ff8000')
    expect(packedToHex(packRgba(255, 128, 0, 16))).toBe('#ff800010')
  })
})

describe('blendPixel', () => {
  it('paints exactly like the current brush in normal mode', () => {
    const random = seededRandom(7)
    const byte = () => (random() * 256) | 0
    for (let sample = 0; sample < 100_000; sample++) {
      const dst = [byte(), byte(), byte(), sample % 5 === 0 ? 0 : byte()] as const
      const src = [byte(), byte(), byte(), sample % 7 === 0 ? 255 : byte()] as const
      const image = makeImageData(1, 1, new Uint8ClampedArray(dst))
      paintPixel(image, 0, 0, [src[0], src[1], src[2], src[3]])
      const expected = packRgba(...(Array.from(image.data) as [number, number, number, number]))
      expect(blendPixel(packRgba(...dst), packRgba(...src))).toBe(expected)
    }
  })

  it('leaves the backdrop alone for transparent sources and zero opacity', () => {
    const dst = packRgba(10, 20, 30, 255)
    expect(blendPixel(dst, packRgba(255, 0, 0, 0))).toBe(dst)
    expect(blendPixel(dst, packRgba(255, 0, 0, 255), 0)).toBe(dst)
  })

  it('scales source alpha by opacity', () => {
    expect(blendPixel(0, packRgba(200, 100, 50, 255), 128)).toBe(packRgba(200, 100, 50, 128))
  })

  // Backdrop (100, 200, 100) under source (200, 100, 0), both opaque.
  it.each<[BlendMode, [number, number, number]]>([
    ['multiply', [78, 78, 0]],
    ['screen', [222, 222, 100]],
    ['darken', [100, 100, 0]],
    ['lighten', [200, 200, 100]],
    ['add', [255, 255, 100]],
    ['difference', [100, 100, 100]],
    // Overlay keys off the backdrop: dark channels multiply, light ones screen.
    ['overlay', [157, 188, 0]]
  ])('blends opaque pixels with %s', (mode, rgb) => {
    const result = blendPixel(packRgba(100, 200, 100), packRgba(200, 100, 0), 255, mode)
    expect(unpackRgba(result)).toEqual([...rgb, 255])
  })

  it('shows the source unblended over a transparent backdrop', () => {
    expect(blendPixel(0, packRgba(200, 100, 0, 255), 255, 'multiply')).toBe(
      packRgba(200, 100, 0, 255)
    )
  })
})
