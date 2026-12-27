import { describe, expect, it } from 'vitest'
import { isShortName, renameInMolang, renameShortName } from './shortNameRename'

const entity = {
  path: 'RP/entity/pig.json',
  text: `{
  "format_version": "1.10.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:pig",
      // Skins by variant.
      "textures": { "default": "textures/pig", "saddle": "textures/saddle" },
      "animations": { "walk": "animation.pig.walk", "move": "controller.animation.pig.move" },
      "render_controllers": ["controller.render.pig"],
      "scripts": { "animate": ["move", { "walk": "q.is_moving" }] }
    }
  }
}`
}
const parse = (text: string) => JSON.parse(text.replace(/\/\/.*$/gm, ''))

describe('short name renames', () => {
  it('renames an animation in the entity, its animate list and its controllers', () => {
    const controller = {
      path: 'RP/animation_controllers/pig.json',
      text: JSON.stringify({
        format_version: '1.10.0',
        animation_controllers: {
          'controller.animation.pig.move': {
            states: { default: { animations: ['walk', { walk: 'q.modified_move_speed' }] } }
          }
        }
      })
    }
    const changes = renameShortName(entity, [controller], 'animation', 'walk', 'stroll')!
    expect(changes.map(change => change.path)).toEqual([entity.path, controller.path])
    const description = parse(changes[0]!.after)['minecraft:client_entity'].description
    expect(Object.keys(description.animations)).toEqual(['stroll', 'move'])
    expect(description.scripts.animate).toEqual(['move', { stroll: 'q.is_moving' }])
    expect(changes[0]!.after).toContain('// Skins by variant.')
    expect(
      parse(changes[1]!.after).animation_controllers['controller.animation.pig.move'].states.default
        .animations
    ).toEqual(['stroll', { stroll: 'q.modified_move_speed' }])
  })

  it('leaves unrelated animation controllers in the same file unchanged', () => {
    const state = { states: { default: { animations: ['walk'] } } }
    const controller = {
      path: 'RP/animation_controllers/shared.json',
      text: JSON.stringify({
        animation_controllers: {
          'controller.animation.pig.move': state,
          'controller.animation.cow.move': state
        }
      })
    }
    const changes = renameShortName(entity, [controller], 'animation', 'walk', 'move.arms')!
    expect(parse(changes[1]!.after).animation_controllers).toEqual({
      'controller.animation.pig.move': { states: { default: { animations: ['move.arms'] } } },
      'controller.animation.cow.move': state
    })
  })

  it.each(['controller.animation.child', { 'controller.animation.child': 'q.is_moving' }])(
    'does not leave an unverified nested controller using the old alias via %j',
    child => {
      const file = {
        path: 'RP/animation_controllers/shared.json',
        text: JSON.stringify({
          animation_controllers: {
            'controller.animation.pig.move': { states: { default: { animations: [child] } } },
            'controller.animation.child': { states: { default: { animations: ['walk'] } } }
          }
        })
      }
      const changes = renameShortName(entity, [file], 'animation', 'walk', 'move.arms')
      expect(changes).toBeNull()
    }
  )

  it.each(['controller.animation.other', { other: 'controller.animation.other' }])(
    'does not leave a legacy controller using the old alias via %j',
    start => {
      const root = parse(entity.text)
      const description = root['minecraft:client_entity'].description
      delete description.scripts
      description.animation_controllers = [start]
      const file = {
        path: 'RP/animation_controllers/shared.json',
        text: JSON.stringify({
          animation_controllers: {
            'controller.animation.pig.move': { states: { default: { animations: ['walk'] } } },
            'controller.animation.other': { states: { default: { animations: ['walk'] } } }
          }
        })
      }
      const owner = { ...entity, text: JSON.stringify(root) }
      const changes = renameShortName(owner, [file], 'animation', 'walk', 'move.arms')
      expect(changes).toBeNull()
    }
  )

  it('renames a texture in render controller Molang, whole names only', () => {
    const render = {
      path: 'RP/render_controllers/pig.json',
      text: JSON.stringify({
        format_version: '1.8.0',
        render_controllers: {
          'controller.render.pig': {
            arrays: { textures: { 'Array.skins': ['Texture.default', 'texture.saddle'] } },
            textures: ['q.is_saddled ? Texture.saddle : Texture.saddles'],
            extension: { note: 'Texture.saddle' }
          }
        }
      })
    }
    const changes = renameShortName(entity, [render], 'texture', 'saddle', 'tack')!
    const controller = parse(changes[1]!.after).render_controllers['controller.render.pig']
    expect(controller.arrays.textures['Array.skins']).toEqual(['Texture.default', 'texture.tack'])
    expect(controller.textures).toEqual(['q.is_saddled ? Texture.tack : Texture.saddles'])
    expect(controller.extension.note).toBe('Texture.saddle')
  })

  it('renames a complete dotted texture key in an array', () => {
    const owner = { ...entity, text: entity.text.replace('"saddle"', '"pig.winter"') }
    const render = {
      path: 'RP/render_controllers/pig.json',
      text: JSON.stringify({
        render_controllers: {
          'controller.render.pig': {
            arrays: { textures: { 'Array.skins': ['Texture.pig.winter'] } },
            extension: { note: 'Texture. pig.winter' }
          }
        }
      })
    }
    const changes = renameShortName(owner, [render], 'texture', 'pig.winter', 'coats')!
    const controller = parse(changes[1]!.after).render_controllers['controller.render.pig']
    expect.soft(controller.arrays.textures['Array.skins']).toEqual(['Texture.coats'])
    expect(controller.extension.note).toBe('Texture. pig.winter')
  })

  it('leaves unrelated render controllers in the same file unchanged', () => {
    const state = { textures: ['Texture.saddle'] }
    const controller = {
      path: 'RP/render_controllers/shared.json',
      text: JSON.stringify({
        render_controllers: {
          'controller.render.pig': state,
          'controller.render.cow': state
        }
      })
    }
    const changes = renameShortName(entity, [controller], 'texture', 'saddle', 'tack')!
    expect(parse(changes[1]!.after).render_controllers).toEqual({
      'controller.render.pig': { textures: ['Texture.tack'] },
      'controller.render.cow': state
    })
  })

  it('refuses taken, invalid and unknown names', () => {
    expect(renameShortName(entity, [], 'texture', 'saddle', 'default')).toBeNull()
    expect(renameShortName(entity, [], 'texture', 'saddle', 'two words')).toBeNull()
    expect(renameShortName(entity, [], 'texture', 'missing', 'tack')).toBeNull()
    expect(
      renameInMolang('variable.texture.saddle + Texture.saddle', 'texture', 'saddle', 'x')
    ).toBe('variable.texture.saddle + Texture.x')
  })

  it('keeps dots for animation names only, as Texture.name would end at one', () => {
    expect(isShortName('animation', 'move.arms')).toBe(true)
    expect(isShortName('texture', 'saddle.red')).toBe(false)
    expect(isShortName('texture', 'saddle_red')).toBe(true)
    expect(isShortName('geometry', '2d')).toBe(false)
  })

  it('renames an effect in the entity and in every keyframe of its clips that fires it', () => {
    const owner = {
      path: 'RP/entity/pig.json',
      text: JSON.stringify({
        'minecraft:client_entity': {
          description: { particle_effects: { smoke: 'demo:smoke', spark: 'demo:spark' } }
        }
      })
    }
    const clips = {
      path: 'RP/animations/pig.json',
      text: JSON.stringify({
        animations: {
          'animation.pig.puff': {
            particle_effects: {
              '0.0': { effect: 'smoke', locator: 'snout' },
              '0.5': [{ effect: 'spark' }, { effect: 'smoke' }]
            }
          },
          // Another entity's clip in the same file: its smoke is its own.
          'animation.cow.puff': { particle_effects: { '0.0': { effect: 'smoke' } } }
        }
      })
    }
    const controllers = {
      path: 'RP/animation_controllers/pig.json',
      text: JSON.stringify({
        animation_controllers: {
          'controller.animation.pig.hurt': {
            states: { hurt: { particle_effects: [{ effect: 'smoke' }] } }
          }
        }
      })
    }
    const users = new Set(['animation.pig.puff', 'controller.animation.pig.hurt'])
    const changes = renameShortName(
      owner,
      [clips, controllers],
      'particle',
      'smoke',
      'puff',
      users
    )!
    expect(
      JSON.parse(changes[0]!.after)['minecraft:client_entity'].description.particle_effects
    ).toEqual({ puff: 'demo:smoke', spark: 'demo:spark' })
    const animations = JSON.parse(changes[1]!.after).animations
    expect(animations['animation.pig.puff'].particle_effects).toEqual({
      '0.0': { effect: 'puff', locator: 'snout' },
      '0.5': [{ effect: 'spark' }, { effect: 'puff' }]
    })
    expect(animations['animation.cow.puff'].particle_effects['0.0'].effect).toBe('smoke')
    expect(
      JSON.parse(changes[2]!.after).animation_controllers['controller.animation.pig.hurt'].states
        .hurt.particle_effects
    ).toEqual([{ effect: 'puff' }])
    expect(renameShortName(owner, [clips], 'particle', 'smoke', 'spark', users)).toBeNull()
  })
})
