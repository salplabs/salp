import { describe, expect, it } from 'vitest'
import {
  spriteTexturePathForParticle,
  textureCandidatesFromProjectFiles,
  textureReferenceForProjectPath
} from './particleSpriteTexture'

describe('sprite texture naming', () => {
  it('derives a stable, source-scoped path from the particle file and sprite key', () => {
    const path = spriteTexturePathForParticle(
      'RP/particles/effects/Fire Burst.particle.json',
      'magic'
    )
    expect(path).toBe('RP/textures/particle/effects_fire_burst_magic.png')
    expect(textureReferenceForProjectPath(path)).toBe('textures/particle/effects_fire_burst_magic')
  })

  it('builds texture picker candidates from project files', () => {
    expect(
      textureCandidatesFromProjectFiles([
        'RP/textures/particle/smoke.png',
        'RP/textures/particle/smoke.png',
        'RP/models/entity/cow.geo.json',
        'RP/textures/blocks/stone.tga'
      ])
    ).toEqual([
      { label: 'textures/blocks/stone.tga', value: 'textures/blocks/stone' },
      { label: 'textures/particle/smoke.png', value: 'textures/particle/smoke' }
    ])
  })
})
