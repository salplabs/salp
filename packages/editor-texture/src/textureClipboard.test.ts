import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'

describe('texture clipboard', () => {
  let clipboard: typeof import('./textureClipboard')
  beforeEach(async () => {
    vi.resetModules()
    clipboard = await import('./textureClipboard')
  })

  it('isolates stored pixels from the source and pasted copies', () => {
    const pixels = new Uint8ClampedArray([10, 20, 30, 255])
    clipboard.setTextureClipboard({
      width: 1,
      height: 1,
      pixels
    })

    pixels[0] = 99
    const copied = clipboard.getTextureClipboard()!
    expect(copied).not.toBe(clipboard.getTextureClipboard())

    expect(copied.pixels[0]).toBe(10)
    copied.pixels[0] = 42
    expect(clipboard.getTextureClipboard()!.pixels[0]).toBe(10)
  })

  it('reports clipboard availability after copying', () => {
    expect(clipboard.hasTextureClipboard()).toBe(false)
    expect(clipboard.getTextureClipboard()).toBeNull()
    clipboard.setTextureClipboard({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) })
    expect(clipboard.hasTextureClipboard()).toBe(true)
  })
})
