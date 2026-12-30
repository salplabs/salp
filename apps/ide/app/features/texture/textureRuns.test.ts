import { readFileSync } from 'node:fs'
import { initSync } from '@jsquash/png/codec/pkg/squoosh_png.js'
import { beforeAll, expect, it } from 'vitest'
import { decodeImageBytes, encodeImageBytes } from '~/shared/image/imageCodec'
import { pngRuns, tgaRuns } from './textureRuns'

beforeAll(() => {
  initSync(readFileSync('node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm'))
})

function image(width: number, height: number) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) } as ImageData
}

async function compare(source: ImageData, format: 'png' | 'tga') {
  const path = 'texture.' + format
  const actual = format === 'png' ? pngRuns(source) : tgaRuns(source)
  expect(actual).toBeDefined()
  const expected = await encodeImageBytes(path, source)
  expect(Buffer.from(actual!).equals(expected)).toBe(true)
  const decoded = await decodeImageBytes(path, actual!)
  expect([decoded.width, decoded.height]).toEqual([source.width, source.height])
  expect(Buffer.from(decoded.data).equals(Buffer.from(source.data))).toBe(true)
}

it.each([256, 514, 4096, 65534])(
  'matches PNG row boundaries and sparse changes at width %i',
  async width => {
    const source = image(width, Math.ceil(65536 / width))
    await compare(source, 'png')
    const words = new Uint32Array(source.data.buffer)
    for (let i = 0; i < words.length; i += 521) words.fill(0x00345678, i, i + 129)
    for (let i = 7; i < source.data.length; i += 2048) source.data[i] = 117
    words[width - 1] = 0xff010101
    words[width] = 0x00ff00ff
    await compare(source, 'png')
  }
)

it('leaves tiny, odd, noisy and unexpectedly dense PNGs to the general encoder', () => {
  expect(pngRuns(image(32, 32))).toBeUndefined()
  expect(pngRuns(image(257, 256))).toBeUndefined()
  const source = image(256, 256)
  const words = new Uint32Array(source.data.buffer)
  for (let i = 0; i < words.length; i++) words[i] = i
  expect(pngRuns(source)).toBeUndefined()
  // The cheap probe misses this pattern. The output bound must catch it.
  for (let i = 1; i < words.length; i += 1025) words[i] = words[i - 1]!
  expect(pngRuns(source)).toBeUndefined()
})

it.each([false, true])(
  'matches TGA raw and repeat packets across odd scanlines (opaque %s)',
  async opaque => {
    const source = image(259, 257)
    const { data } = source
    for (let i = 0; i < data.length; i += 4) data.set([(i >>> 2) & 255, 52, 101, 255], i)
    if (!opaque) data[data.length - 1] = 0
    await compare(source, 'tga')
    data.fill(opaque ? 255 : 0, 4096)
    let pos = 2048
    for (const length of [1, 2, 127, 128, 129, 256, 257]) {
      for (let i = 0; i < length; i++)
        data.set([length & 255, 12, 34, opaque ? 255 : 17], 4 * pos++)
    }
    await compare(source, 'tga')
  }
)

it('preserves palette, gray and packed TGA format selection', () => {
  const source = image(256, 256)
  for (let i = 0; i < 254; i++) source.data.set([i, 0, 0, 255], i * 4)
  source.data.fill(255, 254 * 4)
  source.data.set([255, 255, 255, 255], 0)
  expect(tgaRuns(source)).toBeUndefined()
  for (let i = 0; i < 256; i++) source.data.set([i, i, i, 255], i * 4)
  expect(tgaRuns(source)).toBeUndefined()
  const five = (v: number) => (v << 3) | (v >>> 2)
  for (let i = 0; i < 1024; i++) source.data.set([five(i & 31), five(i >>> 5), 0, 255], i * 4)
  expect(tgaRuns(source)).toBeUndefined()
})
