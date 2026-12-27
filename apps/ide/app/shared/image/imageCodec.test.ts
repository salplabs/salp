import { readFileSync } from 'node:fs'
import { initSync } from '@jsquash/png/codec/pkg/squoosh_png.js'
import { encodeTga } from '@lunapaint/tga-codec'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  decodeImageBytes,
  encodeImageBytes,
  extensionOf,
  imageBytesToPreviewUrl,
  isTgaPath
} from './imageCodec'

describe('imageCodec helpers', () => {
  it('detects tga paths', () => {
    expect(isTgaPath('RP/textures/entity/wolf.tga')).toBe(true)
    expect(isTgaPath('RP/textures/blocks/stone.png')).toBe(false)
    expect(extensionOf('foo/bar.TGA')).toBe('tga')
  })

  it('uses PNG preview bytes for pack icons outside RP/textures', async () => {
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL')
    try {
      await imageBytesToPreviewUrl('SP/pack_icon.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
      expect(createObjectUrl).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/png' }))
    } finally {
      createObjectUrl.mockRestore()
    }
  })

  it('rejects formats that the editor cannot encode without changing the file type', async () => {
    const imageData = { width: 1, height: 1, data: new Uint8ClampedArray(4) } as ImageData
    await expect(encodeImageBytes('RP/textures/entity/wolf.webp', imageData)).rejects.toThrow(
      'not supported'
    )
  })

  it('requests JPEG output for JPEG sources instead of silently encoding PNG', async () => {
    const toBlob = vi.fn((callback: BlobCallback, mime?: string) => {
      const bytes =
        mime === 'image/jpeg'
          ? new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
          : new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      callback(new Blob([bytes], { type: mime }))
    })
    vi.stubGlobal('document', {
      createElement: vi.fn(() => ({
        getContext: () => ({ putImageData: vi.fn() }),
        toBlob
      }))
    })
    try {
      const imageData = { width: 1, height: 1, data: new Uint8ClampedArray(4) } as ImageData
      const bytes = await encodeImageBytes('RP/textures/entity/wolf.jpg', imageData)
      expect([...bytes.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff])
      expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.92)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('PNG samples', () => {
  beforeAll(() => {
    initSync(readFileSync('node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm'))
  })

  const path = 'RP/textures/entity/wolf.png'
  const pixels = new Uint8ClampedArray([123, 45, 67, 0, 234, 121, 13, 64, 140, 75, 31, 255])
  it('decodes packed grayscale rows with the Average filter', async () => {
    // An 8×2 white, one-bit image. The second row predicts from the first.
    const png = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAgAAAACAQAAAABN76BAAAAADElEQVR4nGP4z9wAAAOHAYP4idH9AAAAAElFTkSuQmCC'
      ),
      c => c.charCodeAt(0)
    )
    expect((await decodeImageBytes(path, png)).data).toEqual(new Uint8ClampedArray(64).fill(255))
  })
  it('decodes colors under zero and partial alpha without rounding', async () => {
    // A three-pixel RGBA image encoded independently with pngjs.
    const png = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAAFUlEQVR4AWOu1nVmWJv8xkGcX/I+ABsEBEn1kQWKAAAAAElFTkSuQmCC'
      ),
      c => c.charCodeAt(0)
    )
    const result = await decodeImageBytes(path, png)
    expect(result.data).toEqual(pixels)
  })
  it('retains different alpha values for the same RGB beyond the palette limit', async () => {
    const data = new Uint8ClampedArray(32 * 16 * 4)
    for (let i = 0; i < 512; i++) data.set([i & 255, i >> 8, 0, 255], i * 4)
    data.set([0, 0, 0, 64], 4)
    const bytes = await encodeImageBytes(path, { width: 32, height: 16, data } as ImageData)
    expect((await decodeImageBytes(path, bytes)).data).toEqual(data)
  })
  it('encodes the original RGBA samples including transparent colors', async () => {
    const bytes = await encodeImageBytes(path, { width: 3, height: 1, data: pixels } as ImageData)
    expect([...bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect((await decodeImageBytes(path, bytes)).data).toEqual(pixels)
  })
})

describe('TGA round-trip', () => {
  it('preserves RGBA through decode and encode', async () => {
    const width = 2
    const height = 2
    const rgba = new Uint8Array([255, 0, 0, 128, 0, 255, 0, 1, 0, 0, 255, 255, 10, 20, 30, 0])
    const encoded = await encodeTga({ data: rgba, width, height })
    const path = 'RP/textures/entity/test.tga'
    const decoded = await decodeImageBytes(path, new Uint8Array(encoded.data))
    expect(decoded.width).toBe(width)
    expect(decoded.height).toBe(height)
    expect([...decoded.data]).toEqual([...rgba])

    const reencoded = await encodeImageBytes(path, decoded)
    const decodedAgain = await decodeImageBytes(path, reencoded)
    expect([...decodedAgain.data]).toEqual([...rgba])
  })
})
