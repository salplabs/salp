import { readFileSync } from 'node:fs'
import Ajv2020 from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import sprites from '../../../../../crates/bedrock/bedrock_data/studio/particle/sprites.json'
import spritesSchema from '../../../../../crates/bedrock/bedrock_data/studio/particle/schemas/sprites.schema.json'
import { PARTICLE_SPRITE_LAYOUT, PARTICLE_SPRITES } from './particleStudioData'

const validate = new Ajv2020({ allErrors: true }).compile(spritesSchema)

describe('maintained Particle Studio sprites', () => {
  it('validates the catalog', () => {
    expect(validate(sprites), JSON.stringify(validate.errors)).toBe(true)
    const broken = structuredClone(sprites)
    Object.assign(broken.sprites[0]!, { mode: 'video' })
    expect(validate(broken)).toBe(false)
  })

  it('keeps identifiers unique and artwork matching the layout', () => {
    expect(new Set(PARTICLE_SPRITES.map(sprite => sprite.value)).size).toBe(PARTICLE_SPRITES.length)
    const layout = PARTICLE_SPRITE_LAYOUT
    for (const sprite of PARTICLE_SPRITES) {
      const bytes = readFileSync(
        new URL(
          `../../../../../crates/bedrock/bedrock_data/studio/particle/textures/${sprite.texture}`,
          import.meta.url
        )
      )
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      const animated = sprite.mode === 'animated'
      expect(bytes.readUInt32BE(16)).toBe(layout.frameSize * (animated ? layout.frameCount : 1))
      expect(bytes.readUInt32BE(20)).toBe(layout.frameSize * (animated ? layout.atlasRows : 1))
      if (animated) expect(sprite.atlasRow).toBeLessThan(layout.atlasRows)
    }
  })
})
