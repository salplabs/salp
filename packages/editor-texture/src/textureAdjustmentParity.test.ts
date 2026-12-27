import { expect, it } from 'vite-plus/test'
import { rgbToHsl } from './color'
import { packRgba, unpackRgba } from './sprite/packedColor'
import {
  adjustPackedPixels,
  compileAdjustments,
  type TextureAdjustments
} from './textureTransforms'

const byte = (value: number) => Math.max(0, Math.min(255, Math.round(value)))

/** The filters written plainly: HSL offsets, then contrast around mid grey. */
function adjustColor(rgb: [number, number, number], adjustments: TextureAdjustments): number[] {
  let [hue, saturation, lightness] = rgbToHsl(...rgb)
  hue = (hue + adjustments.hue / 360 + 1) % 1
  saturation = Math.max(0, Math.min(1, saturation * (1 + adjustments.saturation / 100)))
  lightness = Math.max(0, Math.min(1, lightness + adjustments.brightness / 100))
  const q =
    lightness < 0.5 ? lightness * (1 + saturation) : lightness + saturation - lightness * saturation
  const p = 2 * lightness - q
  const channel = (input: number) => {
    const t = input < 0 ? input + 1 : input > 1 ? input - 1 : input
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 0.5) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const factor = (259 * (adjustments.contrast + 255)) / (255 * (259 - adjustments.contrast))
  return [hue + 1 / 3, hue, hue - 1 / 3].map(input => {
    const value = byte((saturation === 0 ? lightness : channel(input)) * 255)
    return byte(factor * (value - 128) + 128)
  })
}

function randomPixels(count: number): Uint32Array {
  let seed = 3
  const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 0xff
  // Bottom rows are grey, which has no hue or saturation.
  return new Uint32Array(count).map((_, index) => {
    const red = random()
    return index < count - 256
      ? packRgba(red, random(), random(), random())
      : packRgba(red, red, red, 255)
  })
}

it.each([
  { hue: 0, saturation: 0, brightness: 0, contrast: 40 },
  { hue: 30, saturation: -20, brightness: 10, contrast: -15 },
  { hue: 0, saturation: 0, brightness: 0, contrast: 0 },
  { hue: -180, saturation: 0, brightness: 0, contrast: 0 },
  { hue: 180, saturation: 50, brightness: -30, contrast: 0 },
  { hue: 0, saturation: 100, brightness: 60, contrast: 0 }
])('adjusts every channel to within a rounding step for %o', adjustments => {
  const source = randomPixels(64 * 64)
  const out = new Uint32Array(source.length)
  const rect = { x: 0, y: 0, width: 64, height: 64 }
  adjustPackedPixels(source, out, 64, rect, null, compileAdjustments(adjustments))
  // A channel halfway between two bytes may round either way.
  let furthest = 0
  source.forEach((color, index) => {
    const [r, g, b, alpha] = unpackRgba(color)
    const expected = alpha === 0 ? [r, g, b] : adjustColor([r, g, b], adjustments)
    const actual = unpackRgba(out[index]!)
    expect(actual[3]).toBe(alpha)
    expected.forEach((value, channel) => {
      furthest = Math.max(furthest, Math.abs(value - actual[channel]!))
    })
  })
  expect(furthest).toBeLessThanOrEqual(1)
})

it('changes only selected pixels with some alpha, and starts each call from the source', () => {
  const grey = packRgba(100, 100, 100)
  // Transparent pixels can still carry a color; a filter must not touch it.
  const hidden = packRgba(100, 100, 100, 0)
  const source = Uint32Array.of(grey, grey, hidden, grey)
  // A 2×2 area at (1, 1) of a 3×3 image, its bottom right pixel not selected.
  const mask = Uint8Array.of(0, 0, 0, 0, 1, 1, 0, 1, 0)
  const rect = { x: 1, y: 1, width: 2, height: 2 }
  const out = new Uint32Array(4)
  const brighten = (brightness: number) =>
    adjustPackedPixels(
      source,
      out,
      3,
      rect,
      mask,
      compileAdjustments({ hue: 0, saturation: 0, brightness, contrast: 0 })
    )
  brighten(50)
  const bright = packRgba(227, 227, 227)
  expect([...out]).toEqual([bright, bright, hidden, grey])
  brighten(0)
  expect([...out]).toEqual([...source])
})
