import { describe, expect, it } from 'vite-plus/test'
import { image } from '../test/image'
import { resizeCanvasImageData } from './textureTransforms'

describe('texture transforms', () => {
  it('crops and pads without resampling according to the anchor', () => {
    const source = image(2, 2, [1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255, 4, 0, 0, 255])
    const padded = resizeCanvasImageData(source, 4, 3, 'right', [9, 8, 7, 6])
    expect([...padded.data]).toEqual([
      9, 8, 7, 6, 9, 8, 7, 6, 1, 0, 0, 255, 2, 0, 0, 255, 9, 8, 7, 6, 9, 8, 7, 6, 3, 0, 0, 255, 4,
      0, 0, 255, 9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6
    ])
  })

  it('crops toward the requested anchor', () => {
    const source = image(2, 2, [1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255, 4, 0, 0, 255])
    const cropped = resizeCanvasImageData(source, 1, 1, 'right')
    expect([...cropped.data]).toEqual([4, 0, 0, 255])
  })
})
