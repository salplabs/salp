import { describe, expect, it } from 'vite-plus/test'
import { entityEffectNames, resolveEntityState, type EntityStateSources } from './entityState'

function sources(definitions: {
  controllers?: Record<string, unknown>
  renderControllers?: Record<string, unknown>
  clips?: string[]
}): EntityStateSources {
  return {
    animationController: async id => definitions.controllers?.[id],
    renderController: async id => definitions.renderControllers?.[id],
    animations: async ids =>
      Object.fromEntries(
        ids.filter(id => definitions.clips?.includes(id)).map(id => [id, { bones: {} }])
      )
  }
}

describe('entity resting state', () => {
  it('loads every clip the entity can reach, whichever plays at rest', async () => {
    // A camel lists sit and dash; neither runs at rest, but either can.
    const camel = await resolveEntityState(
      { animations: { sitting: 'animation.camel.sit', dashing: 'animation.camel.dash' } },
      sources({ clips: ['animation.camel.sit', 'animation.camel.dash'] })
    )
    expect(Object.keys(camel.clips).sort()).toEqual(['animation.camel.dash', 'animation.camel.sit'])
    expect(camel.definition?.description).toMatchObject({
      animations: { sitting: 'animation.camel.sit' }
    })
  })

  it("reaches clips through every state of a 1.8.0 entity's controllers", async () => {
    const controller = {
      initial_state: 'lie_down',
      states: {
        lie_down: { animations: ['lie'], transitions: [{ walking: '!query.is_lying' }] },
        walking: { animations: ['walk'] }
      }
    }
    const state = await resolveEntityState(
      {
        animations: { walk: 'animation.cat.walk', lie: 'animation.cat.lie' },
        animation_controllers: [{ move: 'controller.animation.cat.move' }]
      },
      sources({
        controllers: { 'controller.animation.cat.move': controller },
        clips: ['animation.cat.walk', 'animation.cat.lie']
      })
    )
    expect(Object.keys(state.clips).sort()).toEqual(['animation.cat.lie', 'animation.cat.walk'])
    expect(state.definition?.controllers).toEqual({ 'controller.animation.cat.move': controller })
  })

  it('hides parts only from controllers that draw the default geometry', async () => {
    const state = await resolveEntityState(
      {
        render_controllers: [
          'controller.render.saddle',
          'controller.render.pig',
          'controller.render.flower'
        ]
      },
      sources({
        renderControllers: {
          // An overlay on the same geometry: shows only the saddle when saddled.
          'controller.render.saddle': {
            geometry: 'Geometry.default',
            part_visibility: [{ '*': false }, { saddle: 'query.is_saddled' }]
          },
          'controller.render.pig': {
            geometry: 'query.is_baby ? Geometry.baby : Geometry.default',
            part_visibility: [{ saddle: 'query.is_saddled' }]
          },
          'controller.render.flower': {
            geometry: 'Geometry.flower',
            part_visibility: [{ '*': false }]
          }
        }
      })
    )
    expect(state.hiddenBones(['body', 'head', 'saddle'])).toEqual(['saddle'])
  })

  it('picks the geometry an array index chooses', async () => {
    const state = await resolveEntityState(
      { render_controllers: ['controller.render.sheep'] },
      sources({
        renderControllers: {
          'controller.render.sheep': {
            arrays: { geometries: { 'Array.geos': ['Geometry.default', 'Geometry.sheared'] } },
            geometry: 'Array.geos[query.is_sheared]',
            part_visibility: [{ wool: false }]
          }
        }
      })
    )
    expect(state.hiddenBones(['body', 'wool'])).toEqual(['wool'])
  })

  it('draws with the texture and material the body controller picks', async () => {
    const state = await resolveEntityState(
      {
        materials: { default: 'villager_v2' },
        textures: { mask: 'textures/mask', base: 'textures/villager', baby_base: 'textures/baby' },
        render_controllers: ['controller.render.villager']
      },
      sources({
        renderControllers: {
          'controller.render.villager': {
            arrays: {
              textures: {
                'Array.skins': ['Texture.base'],
                'Array.baby_skins': ['Texture.baby_base']
              }
            },
            materials: [{ '*': 'Material.default' }],
            textures: [
              'query.is_baby ? Array.baby_skins[query.skin_id] : Array.skins[query.skin_id]'
            ]
          }
        }
      })
    )
    expect(state.texture).toBe('textures/villager')
    expect(state.material).toBe('villager_v2')
  })

  it('never hides every part, such as a projectile before its first tick', async () => {
    const state = await resolveEntityState(
      { render_controllers: ['controller.render.wind_charge'] },
      sources({
        renderControllers: {
          'controller.render.wind_charge': { part_visibility: [{ '*': 'query.life_time >= 0.2' }] }
        }
      })
    )
    expect(state.hiddenBones(['bone', 'wind'])).toEqual([])
  })

  it('evaluates array lookups as Molang: nested brackets, script variables, wrapped indices', async () => {
    const controller = (textures: string) => ({
      'controller.render.llama': {
        arrays: {
          textures: { 'Array.Skins': ['Texture.creamy', 'Texture.white', 'Texture.brown'] }
        },
        textures: [textures]
      }
    })
    const pick = async (expression: string, setup: string[] = []) =>
      (
        await resolveEntityState(
          {
            textures: {
              creamy: 'textures/creamy',
              white: 'textures/white',
              brown: 'textures/brown'
            },
            render_controllers: ['controller.render.llama'],
            scripts: { pre_animation: setup }
          },
          sources({ renderControllers: controller(expression) })
        )
      ).texture
    expect(await pick('Array.skins[v.ids[1]]', ['v.ids[1] = 2;'])).toBe('textures/brown')
    expect(await pick('Array.skins[(v.variant > 0) ? v.variant : 0]', ['v.variant = 1;'])).toBe(
      'textures/white'
    )
    expect(await pick('Array.skins[query.variant + 7]')).toBe('textures/white')
    expect(await pick('Array.skins[-1]')).toBe('textures/creamy')
    expect(await pick('Array.skins[-3]')).toBe('textures/creamy')
    expect(await pick('Texture.White')).toBe('textures/white')
  })

  it('reads geometry and material choices the scripts make', async () => {
    const state = await resolveEntityState(
      {
        materials: { default: 'entity_alphatest', glow: 'entity_emissive_alpha' },
        scripts: { initialize: ['variable.sheared = 1;'] },
        render_controllers: ['controller.render.sheep', 'controller.render.body']
      },
      sources({
        renderControllers: {
          // Draws other geometry while sheared: not the body.
          'controller.render.sheep': {
            geometry: 'v.sheared ? Geometry.sheared : Geometry.default',
            part_visibility: [{ '*': false }]
          },
          'controller.render.body': {
            arrays: { materials: { 'Array.mats': ['Material.default', 'Material.glow'] } },
            materials: [{ '*': 'Array.mats[v.sheared]' }],
            part_visibility: [{ wool: '!v.sheared' }]
          }
        }
      })
    )
    expect(state.hiddenBones(['body', 'wool'])).toEqual(['wool'])
    expect(state.material).toBe('entity_emissive_alpha')
  })

  it('ends at cycles in controllers and state transitions', async () => {
    const state = await resolveEntityState(
      {
        animations: {
          a: 'controller.animation.a',
          b: 'controller.animation.b',
          idle: 'animation.idle'
        },
        scripts: { animate: ['a'] }
      },
      sources({
        controllers: {
          'controller.animation.a': {
            initial_state: 'one',
            states: {
              one: { transitions: [{ two: '1' }] },
              two: { animations: ['b', 'idle'], transitions: [{ one: '1' }] }
            }
          },
          // Starts the controller that started it.
          'controller.animation.b': { states: { default: { animations: ['a'] } } }
        },
        clips: ['animation.idle']
      })
    )
    expect(Object.keys(state.clips)).toEqual(['animation.idle'])
    expect(Object.keys(state.definition!.controllers).sort()).toEqual([
      'controller.animation.a',
      'controller.animation.b'
    ])
  })

  it('reads sibling controllers together and keeps them in authored order', async () => {
    const naming = (...names: string[]) => ({ states: { default: { animations: names } } })
    const base = sources({
      controllers: {
        'controller.animation.slow': naming('controller.animation.nested', 'animation.a'),
        'controller.animation.fast': naming('animation.b', 'controller.animation.slow')
      },
      clips: ['animation.a', 'animation.b']
    })
    let active = 0
    let peak = 0
    const state = await resolveEntityState(
      { animations: { slow: 'controller.animation.slow', fast: 'controller.animation.fast' } },
      {
        ...base,
        animationController: async id => {
          peak = Math.max(peak, ++active)
          await new Promise(resolve => setTimeout(resolve, id.endsWith('slow') ? 5 : 1))
          active--
          if (id.endsWith('nested')) throw new Error('missing')
          return base.animationController(id)
        }
      }
    )
    expect(peak).toBe(2)
    expect(Object.keys(state.definition!.controllers)).toEqual([
      'controller.animation.slow',
      'controller.animation.fast',
      'controller.animation.nested'
    ])
    expect(Object.keys(state.clips)).toEqual(['animation.a', 'animation.b'])
  })

  it('survives Molang that does not parse, one expression at a time', async () => {
    // An unsaved render controller mid-edit and a broken initialize line.
    const state = await resolveEntityState(
      {
        animations: { swell: 'animation.creeper.swelling', charge: 'animation.creeper.charge' },
        scripts: {
          initialize: ['variable.broken = (;', 'variable.scale = 1.0;'],
          animate: [{ swell: 'variable.scale > 0.5' }, { charge: 'query.is_charged ?' }]
        },
        render_controllers: ['controller.render.creeper']
      },
      sources({
        renderControllers: {
          'controller.render.creeper': {
            geometry: 'Geometry.default',
            part_visibility: [{ '*': 'query.is_baby ?' }, { charge: false }]
          }
        },
        clips: ['animation.creeper.swelling', 'animation.creeper.charge']
      })
    )
    // The broken condition shows its parts; the valid rule still hides.
    expect(state.hiddenBones(['body', 'charge'])).toEqual(['charge'])
  })
})

describe('entityEffectNames', () => {
  it('names what the clips and controller states fire', () => {
    expect(
      entityEffectNames({
        definition: {
          description: {},
          controllers: {
            'controller.animation.root': {
              states: {
                default: {
                  particle_effects: [{ effect: 'smoke' }, { locator: 'head' }],
                  sound_effects: [{ effect: 'roar' }]
                }
              }
            }
          }
        },
        clips: {
          'animation.puff': {
            particle_effects: { '0': [{ effect: 'smoke' }, { effect: 'dust' }] },
            sound_effects: { '0.5': { effect: 'hiss' } }
          } as never
        }
      })
    ).toEqual({ particles: ['smoke', 'dust'], sounds: ['hiss', 'roar'] })
  })
})
