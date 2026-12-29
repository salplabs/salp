import { afterEach, expect, it, vi } from 'vite-plus/test'
import { loadSharedImage, paintTexture } from './imageCache'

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
