import { describe, expect, it } from 'vitest'
import { decodeUniform, displacementSegments } from './textureSetRenderer'

describe('texture renderer material inputs', () => {
  it('decodes Bedrock hex uniforms, including ARGB alpha', () => {
    expect(decodeUniform('#3366cc', [0, 0, 0, 0])).toEqual([51 / 255, 102 / 255, 204 / 255, 1])
    expect(decodeUniform('#803366cc', [0, 0, 0, 0])).toEqual([
      51 / 255,
      102 / 255,
      204 / 255,
      128 / 255
    ])
  })

  it('decodes two-digit hex values for single-channel layers only', () => {
    expect(decodeUniform('#40', [0, 0, 0, 1], { singleChannel: true })).toEqual([
      64 / 255,
      64 / 255,
      64 / 255,
      1
    ])
    expect(decodeUniform('#40', [0.25, 0.25, 0.25, 1])).toEqual([0.25, 0.25, 0.25, 1])
  })

  it('normalizes Bedrock numeric and array uniforms once', () => {
    expect(decodeUniform(255, [0, 0, 0, 0])).toEqual([1, 1, 1, 1])
    expect(decodeUniform([180, 135, 190, 255], [0, 0, 0, 0])).toEqual([
      180 / 255,
      135 / 255,
      190 / 255,
      1
    ])
    expect(decodeUniform(127, [0, 0, 0, 0])[0]).toBeCloseTo(127 / 255)
  })

  it('caps the displacement grid for large images while preserving aspect', () => {
    expect(displacementSegments(1024, 512, 64)).toEqual({ x: 64, y: 32 })
    expect(displacementSegments(16, 8, 64)).toEqual({ x: 16, y: 8 })
  })
})
