import { TiledImage } from './sprite/tiledImage'
import { randomRgba } from './sprite/testImages'
import { describe, expect, it } from 'vite-plus/test'
import { extractPalette, sortPaletteColors } from './extractPalette'

describe('extractPalette', () => {
  it('returns all unique visible colors, retaining non-opaque alpha', () => {
    const data = new Uint8ClampedArray([
      255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 0, 0, 0, 255, 255, 128, 128, 128, 128
    ])
    const imageData = { data, width: 3, height: 2 } as ImageData
    expect(extractPalette(imageData).sort()).toEqual(
      ['#00ff00', '#80808080', '#0000ff', '#ff0000'].sort()
    )
  })

  it('respects optional maxColors by frequency', () => {
    const data = new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 0])
    const imageData = { data, width: 2, height: 2 } as ImageData
    expect(extractPalette(imageData, 1)).toEqual(['#ff0000'])
  })

  it('can bound palette sampling for large images', () => {
    const imageData = {
      data: new Uint8ClampedArray([
        255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255
      ]),
      width: 4,
      height: 1
    } as ImageData

    expect(extractPalette(imageData, 4, 2)).toHaveLength(2)
  })

  it('keeps sampling bounded for tall textures', () => {
    const height = 1000
    const data = new Uint8ClampedArray(height * 4)
    for (let y = 0; y < height; y++) {
      const index = y * 4
      data[index] = y % 256
      data[index + 1] = Math.floor(y / 256)
      data[index + 3] = 255
    }

    expect(extractPalette({ data, width: 1, height } as ImageData, undefined, 100)).toHaveLength(
      100
    )
  })
})

describe('sortPaletteColors', () => {
  it('puts grays first dark-to-light, then hues dark-to-light', () => {
    expect(sortPaletteColors(['#ffaaaa', '#000000', '#ffffff', '#aa0000', '#808080'])).toEqual([
      '#000000',
      '#808080',
      '#ffffff',
      '#aa0000',
      '#ffaaaa'
    ])
  })
})

it('samples a tiled cel in exactly the same order as the flattened pixels', () => {
  const data = randomRgba(257, 103, 7)
  const tiled = TiledImage.fromRgba(257, 103, data)
  for (const limit of [undefined, 512, 1])
    expect(extractPalette(tiled, 64, limit)).toEqual(
      extractPalette({ width: 257, height: 103, data } as ImageData, 64, limit)
    )
})
