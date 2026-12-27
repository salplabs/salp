import { describe, expect, it } from 'vitest'
import { resolveParticleAssets } from './previewAssets'

describe('resolveParticleAssets', () => {
  it('returns the first lightning-cache texture path', async () => {
    const assets = await resolveParticleAssets(
      {
        requestLightningCacheData: async () => ({
          identifier: ['namespace:flame'],
          texturePath: ['RP/textures/particle/flame.png']
        })
      },
      'RP/particles/flame.json'
    )
    expect(assets).toEqual({
      particlePath: 'RP/particles/flame.json',
      texturePath: 'RP/textures/particle/flame.png'
    })
  })

  it('returns null texture when cache has none', async () => {
    const assets = await resolveParticleAssets(
      {
        requestLightningCacheData: async () => ({ identifier: ['namespace:flame'] })
      },
      'RP/particles/flame.json'
    )
    expect(assets.texturePath).toBeNull()
  })

  it('tolerates cache failures', async () => {
    const assets = await resolveParticleAssets(
      {
        requestLightningCacheData: async () => {
          throw new Error('offline')
        }
      },
      'RP/particles/flame.json'
    )
    expect(assets).toEqual({
      particlePath: 'RP/particles/flame.json',
      texturePath: null
    })
  })
})
