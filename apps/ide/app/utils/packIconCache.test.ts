import { describe, expect, it } from 'vitest'
import { isPlaceholderPng } from './packIconCache'

const png = (width: number, height: number) => {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}AAAA`
}

describe('isPlaceholderPng', () => {
  it('recognizes the scaffold 1×1 pack icon', () => {
    expect(
      isPlaceholderPng(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      )
    ).toBe(true)
  })
  it('keeps real icons and other data', () => {
    expect(isPlaceholderPng(png(64, 64))).toBe(false)
    expect(isPlaceholderPng(png(1, 64))).toBe(false)
    expect(isPlaceholderPng('data:image/jpeg;base64,AAAA')).toBe(false)
  })
})
