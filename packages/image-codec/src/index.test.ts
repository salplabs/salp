import { expect, it } from 'vite-plus/test'
import { decodeImage, encodeImage } from './index'

const image = (width: number, height: number) => ({
  width,
  height,
  data: Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * i) >> 3)
})

it.each(['png', 'tga'] as const)(
  'round-trips %s files of any size',
  format => {
    // The large one outgrows the instance, and the next one needs a new one.
    for (const source of [image(3, 2), image(1200, 1100), image(16, 16)]) {
      const file = encodeImage(format, source)
      expect(decodeImage(format, file)).toEqual(source)
    }
    // Comparing five million values takes seconds on a busy machine.
  },
  30_000
)

it('reads a view into a larger buffer', () => {
  const file = encodeImage('png', image(5, 5))
  const buffer = new Uint8Array(file.length + 9)
  buffer.set(file, 4)
  expect(decodeImage('png', buffer.subarray(4, 4 + file.length))).toEqual(image(5, 5))
})

it('says what is wrong with a file and still works afterwards', () => {
  expect(() => decodeImage('png', Uint8Array.of(1, 2, 3))).toThrow('the format is not supported')
  expect(() => decodeImage('tga', new Uint8Array(4))).toThrow('the file is incomplete')
  expect(() => decodeImage('png', new Uint8Array())).toThrow('the format is not supported')
  // Its header claims 30000 × 30000 pixels, which would take 3.6 GB.
  const huge = Uint8Array.of(0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x30, 0x75, 0x30, 0x75, 32, 0)
  expect(() => decodeImage('tga', huge)).toThrow('the image is too large')
  expect(() => encodeImage('png', { ...image(2, 2), width: 3 })).toThrow('empty')
  // Sides beyond what the format can store trap.
  expect(() => encodeImage('tga', { ...image(1, 1), ...tall })).toThrow()
  expect(decodeImage('tga', encodeImage('tga', image(4, 4)))).toEqual(image(4, 4))
})

const tall = { height: 70000, data: new Uint8ClampedArray(70000 * 4) }
