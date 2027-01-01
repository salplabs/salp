import { Jsonc } from '@salplabs/json-source'
import { onTexts } from '@salplabs/json-source/testing'
import { describe, expect, it } from 'vite-plus/test'
import { blockGeometrySetupPlan, blockSetupPlan, terrainTextureEdit } from './blockSetup'
import {
  attachableSetupPlan,
  freePath,
  entityIdentifierIssue,
  entitySetupPlan,
  geometrySetupPlan,
  geometryShortName,
  linkAnimationEdit,
  linkGeometryEdit,
  linkTextureEdit,
  newPartPlan,
  resourcePackOf,
  suggestEntityIdentifier,
  textureReference,
  VANILLA_ITEM_RENDER_CONTROLLER,
  VANILLA_RENDER_CONTROLLER
} from './modelSetup'
import * as modelSetup from './modelSetup'
import * as blockSetup from './blockSetup'

const { blockGeometryId, blockTextureEdit } = onTexts(blockSetup)
const { linkRenderControllerEdit } = onTexts(modelSetup)

const entity = (description: Record<string, unknown>) =>
  `${JSON.stringify({ format_version: '1.10.0', 'minecraft:client_entity': { description } }, null, 2)}\n`
const describeOf = (text: string) => JSON.parse(text)['minecraft:client_entity'].description

describe('model setup', () => {
  it('finds the resource pack and names things after the geometry', () => {
    expect(resourcePackOf('RP/models/entity/pig.geo.json')).toBe('RP')
    expect(resourcePackOf('packs/res/entity/pig.entity.json')).toBe('packs/res')
    expect(resourcePackOf('loose.geo.json', 'RP')).toBe('RP')
    expect(
      resourcePackOf('__vanilla__/stable/1/r/resource_pack/models/entity/pig.geo.json', 'packs/RP')
    ).toBe('packs/RP')
    expect(geometryShortName('geometry.pig.v1.8')).toBe('pig')
    expect(geometryShortName('geometry.demo.pig', 'demo')).toBe('pig')
    expect(suggestEntityIdentifier('geometry.pig', 'demo')).toBe('demo:pig')
    expect(suggestEntityIdentifier('geometry.pig', null)).toBe('custom:pig')
    expect(textureReference('RP/textures/entity/pig.png', 'RP')).toBe('textures/entity/pig')
  })

  it('checks entity identifiers', () => {
    expect(entityIdentifierIssue('demo:pig')).toBeNull()
    expect(entityIdentifierIssue('pig')).toMatch(/namespace:name/)
    expect(entityIdentifierIssue('Demo:Pig')).toMatch(/lowercase/)
    expect(entityIdentifierIssue('minecraft:pig')).toMatch(/game/)
  })

  it('sets up an entity on vanilla’s default render controller', () => {
    const plan = entitySetupPlan({
      identifier: 'demo:pig',
      geometryId: 'geometry.pig',
      pack: 'RP',
      texture: true,
      animation: false
    })
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.created.map(file => file.path)).toEqual(['RP/entity/pig.entity.json'])
    expect(plan.texturePath).toBe('RP/textures/entity/pig.png')
    expect(describeOf(plan.created[0]!.text)).toMatchObject({
      identifier: 'demo:pig',
      materials: { default: 'entity_alphatest' },
      textures: { default: 'textures/entity/pig' },
      geometry: { default: 'geometry.pig' },
      render_controllers: [VANILLA_RENDER_CONTROLLER]
    })
  })

  it("sets up an attachable on vanilla's item controller, with the item it dresses", () => {
    const plan = attachableSetupPlan({
      identifier: 'demo:hammer',
      geometryId: 'geometry.hammer',
      pack: 'RP',
      texture: true,
      itemPack: 'BP'
    })
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.created.map(file => file.path)).toEqual([
      'RP/attachables/hammer.attachable.json',
      'BP/items/hammer.item.json'
    ])
    expect(JSON.parse(plan.created[0]!.text)['minecraft:attachable'].description).toEqual({
      identifier: 'demo:hammer',
      materials: { default: 'entity_alphatest', enchanted: 'entity_alphatest_glint' },
      textures: {
        default: 'textures/entity/hammer',
        enchanted: 'textures/misc/enchanted_item_glint'
      },
      geometry: { default: 'geometry.hammer' },
      render_controllers: [VANILLA_ITEM_RENDER_CONTROLLER]
    })
    expect(JSON.parse(plan.created[1]!.text)['minecraft:item'].description.identifier).toBe(
      'demo:hammer'
    )
    // A vanilla item keeps its own definition: only its look changes.
    const vanilla = attachableSetupPlan({
      identifier: 'minecraft:stick',
      geometryId: 'geometry.hammer',
      pack: 'RP',
      texture: false,
      itemPack: 'BP'
    })
    if ('error' in vanilla) throw new Error(vanilla.error)
    expect(vanilla.itemPath).toBeNull()
    expect(vanilla.created.map(file => file.path)).toEqual(['RP/attachables/stick.attachable.json'])
  })

  it('sets up an entity with an animation file', () => {
    const plan = entitySetupPlan({
      identifier: 'demo:pig',
      geometryId: 'geometry.pig',
      pack: 'RP',
      texture: false,
      animation: true
    })
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.created.map(file => file.path)).toEqual([
      'RP/entity/pig.entity.json',
      'RP/animations/pig.animation.json'
    ])
    const description = describeOf(plan.created[0]!.text)
    expect(description.render_controllers).toEqual([VANILLA_RENDER_CONTROLLER])
    expect(description.animations).toEqual({ idle: 'animation.pig.idle' })
    expect(description.textures).toBeUndefined()
  })

  it('names new files and identifiers around the ones the project has', () => {
    const files = new Set(['RP/entity/pig.entity.json', 'RP/animations/pig.animation.json'])
    const plan = entitySetupPlan({
      identifier: 'demo:pig',
      geometryId: 'geometry.pig',
      pack: 'RP',
      texture: true,
      animation: true,
      exists: path => files.has(path),
      taken: id => id === 'animation.pig.idle'
    })
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.entityPath).toBe('RP/entity/pig_2.entity.json')
    expect(plan.animationPath).toBe('RP/animations/pig_2.animation.json')
    expect(describeOf(plan.created[0]!.text)).toMatchObject({
      animations: { idle: 'animation.pig.idle_2' }
    })
    expect(freePath('RP/textures/a.png', path => path === 'RP/textures/a.png')).toBe(
      'RP/textures/a_2.png'
    )
  })

  it('makes the geometry an entity names, or one named after it', () => {
    const named = {
      path: 'RP/entity/pig.entity.json',
      text: entity({ identifier: 'demo:pig', geometry: { default: 'geometry.piggy' } })
    }
    const plan = geometrySetupPlan(named, 'RP')
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.geometryPath).toBe('RP/models/entity/piggy.geo.json')
    expect(plan.edited).toEqual([])
    const geometry = JSON.parse(plan.created[0]!.text)['minecraft:geometry'][0]
    expect(geometry.description.identifier).toBe('geometry.piggy')
    expect(geometry.bones).toEqual([{ name: 'root', pivot: [0, 0, 0] }])

    const bare = { path: 'RP/entity/pig.entity.json', text: entity({ identifier: 'demo:pig' }) }
    const fresh = geometrySetupPlan(bare, 'RP')
    if ('error' in fresh) throw new Error(fresh.error)
    expect(fresh.geometryId).toBe('geometry.pig')
    expect(describeOf(fresh.edited[0]!.after).geometry).toEqual({ default: 'geometry.pig' })
    expect(geometrySetupPlan(bare, 'RP', 'not a geometry')).toEqual({
      error: 'Use geometry.name for the model.'
    })
    // A file of that name holding another geometry leaves the new one a free name.
    const taken = geometrySetupPlan(
      bare,
      'RP',
      null,
      path => path === 'RP/models/entity/pig.geo.json'
    )
    if ('error' in taken) throw new Error(taken.error)
    expect(taken.geometryPath).toBe('RP/models/entity/pig_2.geo.json')
    expect(taken.geometryId).toBe('geometry.pig')
  })

  it('links geometries and textures under free names', () => {
    const text = entity({
      identifier: 'demo:pig',
      geometry: { default: 'geometry.a' },
      textures: {}
    })
    const file = new Jsonc(text)
    const geometry = linkGeometryEdit(file, 'geometry.saddle')
    if ('error' in geometry) throw new Error(geometry.error)
    expect(geometry.key).toBe('saddle')
    expect(linkGeometryEdit(file, 'geometry.a')).toEqual({ file, key: 'default' })
    const texture = linkTextureEdit(file, 'textures/entity/pig')
    if ('error' in texture) throw new Error(texture.error)
    expect(texture.key).toBe('default')
    expect(describeOf(texture.file.source).textures).toEqual({ default: 'textures/entity/pig' })
  })

  it('links animations, controllers and render controllers once', () => {
    const text = entity({ identifier: 'demo:pig', animations: { walk: 'animation.other.walk' } })
    const file = new Jsonc(text)
    const clip = linkAnimationEdit(file, 'animation.pig.walk', { animate: false })
    if ('error' in clip) throw new Error(clip.error)
    expect(clip.name).toBe('walk_2')
    expect(describeOf(clip.file.source).scripts).toBeUndefined()
    const controller = linkAnimationEdit(file, 'controller.animation.pig.move', { animate: true })
    if ('error' in controller) throw new Error(controller.error)
    expect(describeOf(controller.file.source).scripts).toEqual({ animate: ['move'] })
    const again = linkAnimationEdit(controller.file, 'controller.animation.pig.move', {
      animate: true
    })
    expect(again).toEqual({ file: controller.file, name: 'move' })
    const drawn = linkRenderControllerEdit(text, VANILLA_RENDER_CONTROLLER)!
    expect(describeOf(drawn).render_controllers).toEqual([VANILLA_RENDER_CONTROLLER])
    expect(linkRenderControllerEdit(drawn, VANILLA_RENDER_CONTROLLER)).toBe(drawn)
  })

  it('creates new parts in their own file, or adds to it', () => {
    const owner = { path: 'RP/entity/pig.entity.json', text: entity({ identifier: 'demo:pig' }) }
    const fresh = newPartPlan('animationController', owner, 'RP', null)
    if ('error' in fresh) throw new Error(fresh.error)
    expect(fresh.created.map(file => file.path)).toEqual([
      'RP/animation_controllers/pig.animation_controllers.json'
    ])
    expect(fresh.id).toBe('controller.animation.pig.main')
    expect(describeOf(fresh.edited[0]!.after)).toMatchObject({
      animations: { main: 'controller.animation.pig.main' },
      scripts: { animate: ['main'] }
    })

    const existing = `${JSON.stringify({ format_version: '1.8.0', animations: { 'animation.pig.idle': {} } }, null, 2)}\n`
    const added = newPartPlan('animation', owner, 'RP', existing)
    if ('error' in added) throw new Error(added.error)
    expect(added.created).toEqual([])
    expect(added.id).toBe('animation.pig.idle_2')
    expect(Object.keys(JSON.parse(added.edited[0]!.after).animations)).toEqual([
      'animation.pig.idle',
      'animation.pig.idle_2'
    ])
    expect(describeOf(added.edited[1]!.after).scripts).toBeUndefined()

    const taken = newPartPlan(
      'renderController',
      owner,
      'RP',
      null,
      id => id === 'controller.render.pig'
    )
    if ('error' in taken) throw new Error(taken.error)
    expect(taken.id).toBe('controller.render.pig_2')
    expect(describeOf(taken.edited[0]!.after).render_controllers).toEqual([
      'controller.render.pig_2'
    ])
  })

  it('sets up a block that draws the geometry with its texture on every face', () => {
    const plan = blockSetupPlan({
      identifier: 'demo:crate',
      geometryId: 'geometry.crate',
      behaviorPack: 'BP',
      resourcePack: 'RP',
      texture: true,
      terrainTexture: null
    })
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.blockPath).toBe('BP/blocks/crate.block.json')
    expect(plan.texturePath).toBe('RP/textures/blocks/crate.png')
    expect(plan.created.map(file => file.path)).toEqual([
      'BP/blocks/crate.block.json',
      'RP/textures/terrain_texture.json'
    ])
    const block = JSON.parse(plan.created[0]!.text)['minecraft:block']
    expect(block.description.identifier).toBe('demo:crate')
    expect(block.components).toEqual({
      'minecraft:geometry': 'geometry.crate',
      'minecraft:material_instances': { '*': { texture: 'crate', render_method: 'alpha_test' } }
    })
    expect(JSON.parse(plan.created[1]!.text).texture_data).toEqual({
      crate: { textures: 'textures/blocks/crate' }
    })
  })

  it('gives a block that exists already the model and texture instead of a new block', () => {
    const text = `${JSON.stringify({ format_version: '1.21.40', 'minecraft:block': { description: { identifier: 'demo:crate' }, components: { 'minecraft:destructible_by_mining': true } } }, null, 2)}\n`
    const plan = blockSetupPlan({
      identifier: 'demo:crate',
      geometryId: 'geometry.crate',
      behaviorPack: 'BP',
      resourcePack: 'RP',
      texture: true,
      terrainTexture: null,
      existingBlock: { path: 'BP/blocks/old_crate.json', text }
    })
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.blockPath).toBe('BP/blocks/old_crate.json')
    expect(plan.created.map(file => file.path)).toEqual(['RP/textures/terrain_texture.json'])
    expect(plan.edited.map(file => file.path)).toEqual(['BP/blocks/old_crate.json'])
    expect(JSON.parse(plan.edited[0]!.after)['minecraft:block'].components).toEqual({
      'minecraft:destructible_by_mining': true,
      'minecraft:geometry': 'geometry.crate',
      'minecraft:material_instances': { '*': { texture: 'crate', render_method: 'alpha_test' } }
    })
  })

  it('adds block textures to terrain_texture.json under a free name', () => {
    const existing = `${JSON.stringify({ texture_name: 'atlas.terrain', texture_data: { crate: { textures: 'textures/blocks/other' } } }, null, 2)}\n`
    const edit = terrainTextureEdit(existing, 'crate', 'textures/blocks/crate')
    if ('error' in edit) throw new Error(edit.error)
    expect(edit.name).toBe('crate_2')
    expect(Object.keys(JSON.parse(edit.text).texture_data)).toEqual(['crate', 'crate_2'])
    expect(terrainTextureEdit(edit.text, 'x', 'textures/blocks/crate')).toEqual({
      text: edit.text,
      name: 'crate_2'
    })
  })

  it('gives a block that draws the default cube a block-sized geometry', () => {
    const text = `${JSON.stringify({ format_version: '1.21.40', 'minecraft:block': { description: { identifier: 'demo:lamp' }, components: {} } }, null, 2)}\n`
    const plan = blockGeometrySetupPlan({ path: 'BP/blocks/lamp.json', text }, 'RP')
    if ('error' in plan) throw new Error(plan.error)
    expect(plan.geometryPath).toBe('RP/models/blocks/lamp.geo.json')
    expect(blockGeometryId(plan.edited[0]!.after)).toBe('geometry.lamp')
    const geometry = JSON.parse(plan.created[0]!.text)['minecraft:geometry'][0]
    expect(geometry.description.texture_width).toBe(16)
    expect(geometry.bones[0].cubes[0].size).toEqual([16, 16, 16])
    const free = blockGeometrySetupPlan(
      { path: 'BP/blocks/lamp.json', text },
      'RP',
      null,
      path => path === 'RP/models/blocks/lamp.geo.json'
    )
    if ('error' in free) throw new Error(free.error)
    expect(free.geometryPath).toBe('RP/models/blocks/lamp_2.geo.json')
    // An object-form geometry keeps its other fields.
    const named = text.replace(
      '"components": {}',
      '"components": { "minecraft:geometry": { "identifier": "geometry.old", "culling": "x" } }'
    )
    const relinked = blockGeometrySetupPlan(
      { path: 'BP/blocks/lamp.json', text: named },
      'RP',
      'geometry.lamp'
    )
    if ('error' in relinked) throw new Error(relinked.error)
    expect(
      JSON.parse(relinked.edited[0]!.after)['minecraft:block'].components['minecraft:geometry']
    ).toEqual({
      identifier: 'geometry.lamp',
      culling: 'x'
    })
  })

  it('draws a new texture on every face of a block', () => {
    const bare = `${JSON.stringify({ 'minecraft:block': { description: { identifier: 'demo:a' }, components: {} } }, null, 2)}\n`
    const added = blockTextureEdit(bare, 'a')!
    expect(JSON.parse(added)['minecraft:block'].components['minecraft:material_instances']).toEqual(
      {
        '*': { texture: 'a', render_method: 'alpha_test' }
      }
    )
    const replaced = blockTextureEdit(added.replace('"alpha_test"', '"blend"'), 'b')!
    expect(
      JSON.parse(replaced)['minecraft:block'].components['minecraft:material_instances']['*']
    ).toEqual({
      texture: 'b',
      render_method: 'blend'
    })
    expect(blockTextureEdit('{}', 'a')).toBeNull()
  })
})
