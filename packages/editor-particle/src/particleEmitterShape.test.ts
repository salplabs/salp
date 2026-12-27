import { describe, expect, it } from 'vite-plus/test'
import { parseParticleDocument } from '@salpland/particle-renderer/core'
import { particleEmitterShapeOutline } from './particleEmitterShape'

const literal = (value: string | number) => {
  const number = Number(value)
  return String(value).trim() !== '' && Number.isFinite(number) ? number : null
}

describe('particle emitter shape outline', () => {
  it('evaluates literal shape values and normalizes directions', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_disc': {
            radius: 2,
            offset: [1, 0, 0],
            plane_normal: [0, 0, 5],
            direction: [0, 3, 4]
          }
        }
      }
    })
    const outline = particleEmitterShapeOutline(config, literal)
    expect(outline).toMatchObject({
      kind: 'disc',
      radius: 2,
      offset: [1, 0, 0],
      planeNormal: [0, 0, 1],
      approximate: false
    })
    expect(outline.direction?.map(value => Number(value.toFixed(2)))).toEqual([0, 0.6, 0.8])
  })

  it('falls back to Bedrock defaults for expressions and marks the outline approximate', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_box': {
            half_dimensions: ['variable.size', 1, -2],
            direction: 'outwards'
          }
        }
      }
    })
    const outline = particleEmitterShapeOutline(config, literal)
    expect(outline.halfDimensions).toEqual([0.5, 1, 2])
    expect(outline.direction).toBeNull()
    expect(outline.approximate).toBe(true)
  })
})
