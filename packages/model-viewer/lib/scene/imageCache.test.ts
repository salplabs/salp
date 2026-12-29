import { afterEach, expect, it, vi } from 'vite-plus/test'
import { loadSharedImage, markPaint, paintRegion, paintTexture } from './imageCache'

afterEach(() => vi.unstubAllGlobals())

it('shares overlapping decodes, retries broken images and keeps live images reusable', async () => {
  const images: TestImage[] = []
  class TestImage extends EventTarget {
    complete = false
    naturalWidth = 4
    constructor() {
      super()
      images.push(this)
    }
  }
  vi.stubGlobal('Image', TestImage)
  const first = loadSharedImage('blob:skin')
  expect(loadSharedImage('blob:skin')).toBe(first)
  images[0]!.dispatchEvent(new Event('error'))
  await expect(first).rejects.toThrow('decoded')
  const retry = loadSharedImage('blob:skin')
  images[1]!.dispatchEvent(new Event('load'))
  expect(await retry).toBe(images[1])
  expect(await loadSharedImage('blob:skin')).toBe(images[1])
  expect(images).toHaveLength(2)
})

it('borrows only the supplied RGBA view including transparent RGB', () => {
  const bytes = new Uint8ClampedArray([1, 2, 3, 4, 50, 60, 70, 0, 9])
  const { image } = paintTexture({ data: bytes.subarray(4, 8), width: 1, height: 1 } as ImageData)
  expect(image.data.buffer).toBe(bytes.buffer)
  expect(Array.from(image.data)).toEqual([50, 60, 70, 0])
})

it('merges dabs until submission and falls back to full pixels for a lagging view', () => {
  const tex = paintTexture({ data: new Uint8ClampedArray(128), width: 8, height: 4 } as ImageData)
  markPaint(tex, { left: 1, top: 2, right: 3, bottom: 3 })
  markPaint(tex, { left: 4, top: 1, right: 9, bottom: 2 })
  expect(paintRegion(tex, 0)).toMatchObject({ left: 1, top: 1, right: 8, bottom: 3 })
  expect(paintRegion(tex, 0)).toBeUndefined()
  markPaint(tex, { left: 0, top: 0, right: 1, bottom: 1 })
  expect(paintRegion(tex, 2)).toMatchObject({ left: 0, top: 0, right: 1, bottom: 1 })
  markPaint(tex, { left: 9, top: 2, right: 10, bottom: 3 })
  expect(tex.version).toBe(3)
  markPaint(tex)
  expect(paintRegion(tex, 3)).toMatchObject({ left: 0, top: 0, right: 8, bottom: 4 })
})
