import { describe, expect, it } from 'vitest'
import { mediaKindForPath, mimeForPath, texturePreviewScale } from './mediaKinds'

describe('texturePreviewScale', () => {
  it('scales common Bedrock texture sizes up to ~384px', () => {
    expect(texturePreviewScale(16, 16)).toBe(24)
    expect(texturePreviewScale(32, 32)).toBe(12)
    expect(texturePreviewScale(64, 64)).toBe(6)
    expect(texturePreviewScale(128, 128)).toBe(3)
  })

  it('keeps large textures at 1x', () => {
    expect(texturePreviewScale(384, 384)).toBe(1)
    expect(texturePreviewScale(512, 256)).toBe(1)
  })

  it('uses the longer edge for non-square images', () => {
    expect(texturePreviewScale(16, 64)).toBe(6)
  })
})

describe('sound bank routing', () => {
  it('opens FSB files as binary audio rather than text', () => {
    expect(mediaKindForPath('RP/sounds/cow.FSB')).toBe('audio')
    expect(mimeForPath('RP/sounds/cow.fsb')).toBe('application/octet-stream')
  })
})
