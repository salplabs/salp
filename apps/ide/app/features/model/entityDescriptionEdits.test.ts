import { onTexts } from '@salplabs/json-source/testing'
import { describe, expect, it } from 'vitest'
import * as descriptionEdits from './entityDescriptionEdits'

const {
  appendDescriptionItem,
  descriptionPointer,
  descriptionValue,
  moveDescriptionItem,
  setDescriptionValue
} = onTexts(descriptionEdits)

const entity = `{
  "format_version": "1.10.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:pig",
      // The coats.
      "render_controllers": ["controller.render.pig", { "controller.render.saddle": "q.is_saddled" }],
      "spawn_egg": { "base_color": "#f0a5a2" }
    }
  }
}`
const parse = (text: string) =>
  JSON.parse(text.replace(/\/\/.*$/gm, ''))['minecraft:client_entity'].description

describe('entity description edits', () => {
  it('finds the description of a client entity or attachable', () => {
    expect(descriptionPointer(entity)).toBe('/minecraft:client_entity/description')
    expect(descriptionPointer('{ "minecraft:attachable": { "description": {} } }')).toBe(
      '/minecraft:attachable/description'
    )
    expect(descriptionPointer('{ "minecraft:entity": { "description": {} } }')).toBeNull()
  })

  it('sets, adds and removes values, creating the objects above them and keeping comments', () => {
    let text = setDescriptionValue(entity, ['spawn_egg', 'overlay_color'], '#db635f')!
    expect(parse(text).spawn_egg).toEqual({ base_color: '#f0a5a2', overlay_color: '#db635f' })
    text = setDescriptionValue(text, ['scripts', 'scale'], '0.5')!
    expect(parse(text).scripts).toEqual({ scale: '0.5' })
    text = setDescriptionValue(text, ['hide_armor'], true)!
    expect(descriptionValue(text, ['hide_armor'])).toBe(true)
    text = setDescriptionValue(text, ['spawn_egg', 'base_color'], undefined)!
    expect(parse(text).spawn_egg).toEqual({ overlay_color: '#db635f' })
    expect(setDescriptionValue(text, ['missing'], undefined)).toBe(text)
    expect(text).toContain('// The coats.')
  })

  it('appends to, reorders and creates arrays', () => {
    let text = moveDescriptionItem(entity, ['render_controllers'], 1, 0)!
    expect(parse(text).render_controllers).toEqual([
      { 'controller.render.saddle': 'q.is_saddled' },
      'controller.render.pig'
    ])
    text = appendDescriptionItem(text, ['render_controllers'], 'controller.render.glow')!
    expect(parse(text).render_controllers).toHaveLength(3)
    text = appendDescriptionItem(text, ['scripts', 'animate'], 'walk')!
    expect(parse(text).scripts.animate).toEqual(['walk'])
    expect(moveDescriptionItem(text, ['render_controllers'], 0, 5)).toBeNull()
    // A missing array index does not become an object key beside the array.
    expect(setDescriptionValue(text, ['render_controllers', 7], 'controller.render.x')).toBeNull()
    expect(setDescriptionValue(text, ['scripts', 'animate', 0, 'walk'], 'q.x')).toBeNull()
  })
})
