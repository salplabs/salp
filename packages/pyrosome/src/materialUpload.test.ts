import { expect, it, vi } from 'vite-plus/test'
import { paintTexture as gpu } from './device'
import { glSurface, tryGlSurface, paintTexture as gl } from './program'

const image = { width: 7, height: 21, data: new Uint8ClampedArray(7 * 21 * 4) }
const region = { left: 2, top: 1, right: 5, bottom: 3 }

it('addresses a frame inside a strip without changing the source pitch or repacking rows', () => {
  const writeTexture = vi.fn()
  const device = { queue: { writeTexture } } as unknown as GPUDevice
  const texture = {} as GPUTexture
  gpu(device, image, texture)
  gpu(device, image, texture, undefined, 2)
  gpu(device, image, texture, region, 1)
  expect(writeTexture.mock.calls).toEqual([
    [{ texture, origin: { x: 0, y: 0 } }, image.data, { offset: 0, bytesPerRow: 28 }, [7, 21]],
    [{ texture, origin: { x: 0, y: 0 } }, image.data, { offset: 392, bytesPerRow: 28 }, [7, 7]],
    [{ texture, origin: { x: 2, y: 1 } }, image.data, { offset: 232, bytesPerRow: 28 }, [3, 2]]
  ])
  expect(writeTexture.mock.calls[2]![1]).toBe(image.data)
})

it('restores WebGL row length after a partial upload, even on failure', () => {
  const texSubImage2D = vi.fn(),
    pixelStorei = vi.fn()
  const context = {
    texSubImage2D,
    pixelStorei,
    UNPACK_ROW_LENGTH: 1,
    TEXTURE_2D: 2,
    RGBA: 3,
    UNSIGNED_BYTE: 4
  } as unknown as WebGL2RenderingContext
  gl(context, image, region, 1)
  gl(context, image, undefined, 2)
  gl(context, image)
  expect(texSubImage2D.mock.calls).toEqual([
    [2, 0, 2, 1, 3, 2, 3, 4, image.data, 232],
    [2, 0, 0, 0, 7, 7, 3, 4, image.data, 392],
    [2, 0, 0, 0, 7, 21, 3, 4, image.data, 0]
  ])
  expect(pixelStorei.mock.calls).toEqual([
    [1, 7],
    [1, 0]
  ])
  texSubImage2D.mockImplementationOnce(() => {
    throw Error('interrupted')
  })
  expect(() => gl(context, image, region)).toThrow('interrupted')
  expect(pixelStorei).toHaveBeenLastCalledWith(1, 0)
})

it('keeps the optional GL probe nullable while required surfaces report failure', () => {
  const canvas = { getContext: () => null } as unknown as HTMLCanvasElement
  expect(tryGlSurface(canvas)).toBeNull()
  expect(() => glSurface(canvas)).toThrow('WebGL2 unavailable')
})
