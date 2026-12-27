import { describe, expect, it } from 'vitest'
import { tintFilter } from './studioBiomeTint'

function tint(
  rgba: number[],
  color: Parameters<typeof tintFilter>[0],
  layers: Parameters<typeof tintFilter>[1]
) {
  const packed = new Uint32Array(new Uint8ClampedArray(rgba).buffer)
  tintFilter(color, layers)(packed, { x: 0, y: 0, width: packed.length, height: 1 })
  return [...new Uint8ClampedArray(packed.buffer)]
}

describe('studio biome tint filter', () => {
  it.each([
    { normal: true, colorable: true, expected: [68, 148, 21, 255, 71, 131, 141, 128] },
    { normal: false, colorable: true, expected: [120, 200, 60, 255, 71, 131, 141, 128] },
    { normal: true, colorable: false, expected: [68, 148, 21, 255, 90, 150, 210, 128] }
  ])(
    'tints packed pixels with normal=$normal and colorable=$colorable',
    ({ normal, colorable, expected }) => {
      const pixels = [120, 200, 60, 255, 90, 150, 210, 128, 255, 255, 255, 0, 10, 20, 30, 1]
      const color = { r: 145, g: 189, b: 89 }
      expect(tint(pixels, color, { normal, colorable })).toEqual([
        ...expected,
        255,
        255,
        255,
        0,
        10,
        20,
        30,
        1
      ])
    }
  )

  it('uses alpha as the tint mask while preserving alpha', () => {
    const pixels = [100, 200, 50, 17, 255, 255, 255, 0]
    const color = { r: 128, g: 64, b: 32 }
    expect(tint(pixels, color, { normal: true, colorable: true })).toEqual([
      97, 190, 47, 17, 255, 255, 255, 0
    ])
  })

  it('tints only the selected alpha-derived layers', () => {
    const pixels = [100, 200, 50, 128, 100, 200, 50, 255]
    const color = { r: 200, g: 100, b: 25 }
    expect(tint(pixels, color, { normal: false, colorable: true })).toEqual([
      89, 139, 27, 128, 100, 200, 50, 255
    ])
    expect(tint(pixels, color, { normal: true, colorable: false })).toEqual([
      100, 200, 50, 128, 78, 78, 5, 255
    ])
    expect(tint(pixels, color, { normal: false, colorable: false })).toEqual(pixels)
  })
})
