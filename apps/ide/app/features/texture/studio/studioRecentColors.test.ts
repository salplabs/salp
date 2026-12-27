import { describe, expect, it } from 'vitest'
import { packRgba } from '@salpland/editor-texture/sprite'
import { pushRecentColor } from './studioRecentColors'

describe('recent colors', () => {
  it('moves a reused color to the front and keeps the newest', () => {
    const red = packRgba(255, 0, 0)
    const green = packRgba(0, 255, 0)
    const blue = packRgba(0, 0, 255)
    expect(pushRecentColor([red, green], green)).toEqual([green, red])
    expect(pushRecentColor([red, green], blue, 2)).toEqual([blue, red])
  })
})
