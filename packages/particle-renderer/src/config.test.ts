import { describe, expect, it } from 'vite-plus/test'
import { parseParticleDocument } from './config'

describe('parseParticleDocument', () => {
  it('keeps default motion and flipbook modes when their last override is cleared', () => {
    for (const motion of ['dynamic', 'parametric'] as const) {
      const config = parseParticleDocument({
        particle_effect: {
          components: {
            [`minecraft:particle_motion_${motion}`]: {},
            'minecraft:particle_appearance_billboard': { uv: { flipbook: {} } }
          }
        }
      })
      expect(config.motion).toBe(motion)
      expect(config.textureMode).toBe('animated')
      expect(config.diagnostics.some(issue => issue.code === 'static-motion')).toBe(false)
    }
  })
  it('enables presence-only lighting and default collision components', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:particle_appearance_lighting': {},
          'minecraft:particle_motion_collision': {}
        }
      }
    })
    expect(config.lighting).toBe(true)
    expect(config.collision?.enabled).toBe('1')
    expect(parseParticleDocument({ particle_effect: { components: {} } }).lighting).toBe(false)
  })

  it('reads the selected emitter shape instead of an empty box fallback', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_sphere': {
            offset: [1, 2, 3],
            radius: '4',
            direction: 'outwards'
          }
        }
      }
    })

    expect(config.shape).toBe('sphere')
    expect(config.shapeOffset).toEqual(['1', '2', '3'])
    expect(config.shapeRadius).toBe('4')
    expect(config.direction).toBe('outwards')
  })

  it('normalizes scalar components and Bedrock initialization/render settings', () => {
    const config = parseParticleDocument({
      particle_effect: {
        description: { basic_render_parameters: { material: 'particles_add' } },
        components: {
          'minecraft:emitter_initialization': {
            creation_expression: 'variable.Created = 1',
            per_update_expression: 'variable.EmitterAge = variable.EmitterAge + 1'
          },
          'minecraft:particle_initialization': {
            per_update_expression: 'variable.ParticleValue = variable.ParticleAge',
            per_render_expression: 'variable.RenderValue = 1'
          },
          'minecraft:emitter_local_space': { position: true, rotation: true, velocity: true },
          'minecraft:emitter_shape_custom': { offset: [1, 2, 3], direction: [0, 1, 0] },
          'minecraft:particle_initial_speed': 5,
          'minecraft:particle_appearance_tinting': {
            color: ['variable.ParticleRandom1', 0.5, 1, 0.75]
          },
          'minecraft:particle_appearance_billboard': {
            facing_camera_mode: 'direction_z',
            direction: { mode: 'custom_direction', custom_direction: [1, 0, 0] },
            uv: {
              flipbook: {
                base_UV: [0, 0],
                size_UV: [8, 8],
                step_UV: [8, 0],
                frames_per_second: 8,
                max_frame: 2,
                loop: false,
                stretch_to_lifetime: true
              }
            }
          }
        }
      }
    })

    expect(config.speed).toBe('5')
    expect(config.shape).toBe('custom')
    expect(config.emitterLocalSpace).toEqual({ position: true, rotation: true, velocity: true })
    expect(config.emitterCreationExpressions).toEqual(['variable.Created = 1'])
    expect(config.emitterUpdateExpressions).toEqual([
      'variable.EmitterAge = variable.EmitterAge + 1'
    ])
    expect(config.particleUpdateExpressions).toEqual([
      'variable.ParticleValue = variable.ParticleAge'
    ])
    expect(config.directionMode).toBe('custom_direction')
    expect(config.textureMode).toBe('animated')
    expect(config.flipbookLoop).toBe(false)
    expect(config.flipbookStretchToLifetime).toBe(true)
  })

  it('preserves vector particle initial speed expressions', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:particle_initial_speed': ['0', 'math.random(-1, -2)', 0]
        }
      }
    })

    expect(config.speed).toBe('0')
    expect(config.speedVector).toEqual(['0', 'math.random(-1, -2)', '0'])
  })

  it('keeps Molang direction vectors as expressions and uses disc normals', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_box': {
            direction: ['math.random(-1,1)', 1, 'variable.deg']
          }
        }
      }
    })

    expect(config.directionVector).toEqual(['math.random(-1,1)', '1', 'variable.deg'])

    const disc = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_disc': {
            direction: [0, -1, 0],
            plane_normal: 'z'
          }
        }
      }
    })
    expect(disc.directionVector).toEqual(['0', '-1', '0'])
    expect(disc.shapePlaneNormal).toEqual(['0', '0', '1'])
  })

  it('normalizes particle lifetime event names', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_lifetime_events': {
            creation_event: ['birth_event'],
            expiration_event: ['death_event']
          },
          'minecraft:particle_lifetime_events': {
            creation_event: ['pspawn'],
            expiration_event: ['death']
          }
        }
      }
    })

    expect(config.emitterCreationEvents).toEqual(['birth_event'])
    expect(config.emitterExpirationEvents).toEqual(['death_event'])
    expect(config.particleCreationEvents).toEqual(['pspawn'])
    expect(config.particleExpirationEvents).toEqual(['death'])
  })

  it('accepts Bedrock custom billboard direction spelling', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:particle_appearance_billboard': {
            facing_camera_mode: 'direction_z',
            direction: { mode: 'custom', custom_direction: [0, -1, 0] }
          }
        }
      }
    })

    expect(config.directionMode).toBe('custom_direction')
    expect(config.directionCustom).toEqual([0, -1, 0])
  })

  it('uses Bedrock defaults for rates, lifetime, speed, and shape direction', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_sphere': {}
        }
      }
    })

    expect(config.rate).toBe('1')
    expect(config.amount).toBe('10')
    expect(config.maximum).toBe('50')
    expect(config.activeTime).toBe('10')
    expect(config.speed).toBe('0')
    expect(config.direction).toBe('outwards')
  })

  it('preserves Molang custom direction expressions and both texture dimension spellings', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:particle_appearance_billboard': {
            direction: {
              mode: 'custom',
              custom_direction: ['variable.x', 0, 'math.sin(variable.t)']
            },
            uv: {
              uv: [0, 0],
              uv_size: [8, 8],
              texturewidth: 32,
              textureheight: 16
            }
          }
        }
      }
    })

    expect(config.directionCustom).toEqual(['variable.x', 0, 'math.sin(variable.t)'])
    expect(config.textureSize).toEqual(['32', '16'])
  })

  it('keeps the disc normal default independent from its emission direction', () => {
    const config = parseParticleDocument({
      particle_effect: {
        components: {
          'minecraft:emitter_shape_disc': { direction: [0, 0, 1] },
          'minecraft:particle_motion_collision': {
            collision_event: [{ event: 'hit', min_speed: '3' }, 'slow_hit']
          }
        }
      }
    })

    expect(config.shapePlaneNormal).toEqual(['0', '1', '0'])
    expect(config.collision?.eventDefinitions).toEqual([
      { event: 'hit', minSpeed: '3' },
      { event: 'slow_hit', minSpeed: '2' }
    ])
  })
})
