import { describe, expect, it } from 'vitest'
import {
  locomotionTemplate,
  nameClipEdit,
  unnameClipEdit,
  variantSkinsTemplate
} from './entityTemplates'

const entity = {
  path: 'RP/entity/pig.entity.json',
  text: `{
  "format_version": "1.10.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:pig",
      // Coats.
      "textures": { "default": "textures/pig", "spotted": "textures/pig_spotted" },
      "animations": { "walk": "animation.pig.walk" },
      "scripts": { "animate": ["look"] }
    }
  }
}`
}
const parse = (text: string) => JSON.parse(text.replace(/\/\/.*$/gm, ''))

describe('entity templates', () => {
  it('places controllers beside the entity folder in a project-root resource pack', () => {
    const result = locomotionTemplate({ ...entity, path: 'entity/pig.entity.json' })
    if ('error' in result) throw new Error(result.error)
    expect(result.created[0]!.path).toBe('animation_controllers/pig.animation_controllers.json')
  })

  it('keeps the configured resource pack when a parent is also named Entity', () => {
    const result = locomotionTemplate(
      { ...entity, path: 'Entity/RP/entity/pig.entity.json' },
      'Entity/RP'
    )
    if ('error' in result) throw new Error(result.error)
    expect(result.created[0]!.path).toBe(
      'Entity/RP/animation_controllers/pig.animation_controllers.json'
    )
  })

  it('adds a walk/idle controller and runs it from the animate list', () => {
    const result = locomotionTemplate(entity)
    if ('error' in result) throw new Error(result.error)
    expect(result.created[0]!.path).toBe('RP/animation_controllers/pig.animation_controllers.json')
    const controller = parse(result.created[0]!.text).animation_controllers[
      'controller.animation.pig.locomotion'
    ]
    expect(controller.states.moving.animations).toEqual(['walk'])
    expect(controller.states.default.animations).toEqual([])
    const description = parse(result.edited[0]!.after)['minecraft:client_entity'].description
    expect(description.animations.locomotion).toBe('controller.animation.pig.locomotion')
    expect(description.scripts.animate).toEqual(['look', 'locomotion'])
    expect(result.edited[0]!.after).toContain('// Coats.')
    expect(locomotionTemplate({ ...entity, text: result.edited[0]!.after })).toEqual({
      error: 'This entity already has a locomotion controller.'
    })
  })

  it('gathers the textures into a skins array picked by variant', () => {
    const render = {
      path: 'RP/render_controllers/pig.json',
      text: JSON.stringify({
        format_version: '1.8.0',
        render_controllers: { 'controller.render.pig': { textures: ['Texture.default'] } }
      })
    }
    const result = variantSkinsTemplate(entity, render, 'controller.render.pig')
    if ('error' in result) throw new Error(result.error)
    const controller = parse(result.edited[0]!.after).render_controllers['controller.render.pig']
    expect(controller.arrays.textures['Array.skins']).toEqual([
      'Texture.default',
      'Texture.spotted'
    ])
    expect(controller.textures).toEqual(['Array.skins[query.variant]'])
  })
})

describe('nameClipEdit', () => {
  it('names a clip in the entity, after the names it already uses, keeping comments', () => {
    const named = nameClipEdit(entity, 'animation.pig.walk_copy', 'walk_copy')
    if ('error' in named) throw new Error(named.error)
    expect(named.name).toBe('walk_copy')
    expect(named.text).toContain('// Coats.')
    expect(parse(named.text)['minecraft:client_entity'].description.animations).toEqual({
      walk: 'animation.pig.walk',
      walk_copy: 'animation.pig.walk_copy'
    })
    const again = nameClipEdit(
      { ...entity, text: named.text },
      'animation.pig.walk_copy2',
      'walk_copy'
    )
    if ('error' in again) throw new Error(again.error)
    expect(again.name).toBe('walk_copy_2')
  })

  it('keeps the name a clip already has, and adds animations when the entity has none', () => {
    const existing = nameClipEdit(entity, 'animation.pig.walk', 'other')
    expect(existing).toEqual({ text: entity.text, name: 'walk' })
    const bare = {
      path: entity.path,
      text: '{ "minecraft:client_entity": { "description": { "identifier": "demo:pig" } } }'
    }
    const added = nameClipEdit(bare, 'animation.pig.idle', 'idle')
    if ('error' in added) throw new Error(added.error)
    expect(parse(added.text)['minecraft:client_entity'].description.animations).toEqual({
      idle: 'animation.pig.idle'
    })
  })
})

describe('unnameClipEdit', () => {
  it("drops a deleted clip's short names and the scripts that start them, keeping comments", () => {
    const text = `{
  "minecraft:client_entity": {
    "description": {
      // Clips.
      "animations": { "walk": "animation.pig.walk", "look": "animation.pig.look" },
      "scripts": { "animate": ["look", { "walk": "query.modified_move_speed" }] }
    }
  }
}`
    const result = unnameClipEdit({ path: entity.path, text }, 'animation.pig.walk')
    if ('error' in result) throw new Error(result.error)
    expect(result.names).toEqual(['walk'])
    expect(result.text).toContain('// Clips.')
    const description = parse(result.text)['minecraft:client_entity'].description
    expect(description.animations).toEqual({ look: 'animation.pig.look' })
    expect(description.scripts.animate).toEqual(['look'])
  })

  it('leaves the entity alone when it never named the clip', () => {
    expect(unnameClipEdit(entity, 'animation.pig.idle')).toEqual({ text: entity.text, names: [] })
  })
})
