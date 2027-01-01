import { describe, expect, it } from 'vitest'
import { createAssetKindResolver } from './assetKinds'

describe('asset kind resolver', () => {
  it('classifies media by extension', () => {
    const resolve = createAssetKindResolver()
    expect(resolve('RP/textures/entity.png')).toBe('texture')
    expect(resolve('RP/textures/entity.TGA')).toBe('texture')
  })

  it('remembers particle paths and supports content detection', () => {
    const resolve = createAssetKindResolver()
    expect(resolve('custom/effect.json', '{"particle_effect": {}}')).toBe('particle')
    expect(resolve('custom/effect.json')).toBe('particle')
    expect(resolve('custom/other.json')).toBe('unknown')
  })
})
