import { onTexts } from '@salplabs/json-source/testing'
import { describe, expect, it } from 'vitest'
import {
  placeRenderControllerCopy,
  renderControllerCopyId,
  renderControllerCopyPath
} from './renderControllerCopies'
import * as controllerCopies from './renderControllerCopies'

const { switchRenderControllerEdit } = onTexts(controllerCopies)

const entity = `{
  "format_version": "1.10.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:llama",
      // Body first, then the decor while chested.
      "render_controllers": [
        "controller.render.llama",
        { "controller.render.llama_decor": "query.is_chested" }
      ]
    }
  }
}`
const listed = (text: string) =>
  JSON.parse(text.replace(/\/\/.*$/gm, ''))['minecraft:client_entity'].description
    .render_controllers

describe('render controller copies', () => {
  it('names the copy after the entity, skipping taken identifiers', () => {
    const taken = new Set(['controller.render.llama_2'])
    expect(renderControllerCopyId('controller.render.pig', 'demo:llama', id => taken.has(id))).toBe(
      'controller.render.llama'
    )
    // The original's own name is never the copy's.
    expect(
      renderControllerCopyId('controller.render.llama', 'demo:llama', id => taken.has(id))
    ).toBe('controller.render.llama_3')
    expect(renderControllerCopyPath('attachables/llama.json', 'demo:llama')).toBe(
      'render_controllers/llama.render_controllers.json'
    )
    expect(renderControllerCopyPath('Entity/RP/entity/llama.json', 'demo:llama', 'Entity/RP')).toBe(
      'Entity/RP/render_controllers/llama.render_controllers.json'
    )
    expect(renderControllerCopyPath('RP/entity/llama.entity.json', 'demo:llama')).toBe(
      'RP/render_controllers/llama.render_controllers.json'
    )
  })

  it('switches the entity to the copy, keeping its condition and comments', () => {
    let text = switchRenderControllerEdit(
      entity,
      'controller.render.llama',
      'controller.render.mine'
    )!
    text = switchRenderControllerEdit(
      text,
      'controller.render.llama_decor',
      'controller.render.decor'
    )!
    expect(listed(text)).toEqual([
      'controller.render.mine',
      { 'controller.render.decor': 'query.is_chested' }
    ])
    expect(text).toContain('// Body first')
    expect(switchRenderControllerEdit(entity, 'controller.render.none', 'x')).toBeNull()
  })

  it("copies beside a project original, or into the entity's own file", () => {
    const original = {
      path: 'RP/render_controllers/llama.render_controllers.json',
      text: `{ "render_controllers": { "controller.render.llama": { "textures": ["Texture.default"] } } }`
    }
    const beside = placeRenderControllerCopy({
      from: 'controller.render.llama',
      to: 'controller.render.mine',
      controller: null,
      original,
      target: { path: 'unused', text: null }
    })!
    expect(beside.path).toBe(original.path)
    expect(JSON.parse(beside.after).render_controllers['controller.render.mine']).toEqual({
      textures: ['Texture.default']
    })
    // A vanilla original: a new file, or the entity's existing one.
    const created = placeRenderControllerCopy({
      from: 'controller.render.llama',
      to: 'controller.render.mine',
      controller: { geometry: 'Geometry.default' },
      original: null,
      target: { path: 'RP/render_controllers/mine.render_controllers.json', text: null }
    })!
    expect(created.before).toBeNull()
    expect(JSON.parse(created.after).render_controllers).toEqual({
      'controller.render.mine': { geometry: 'Geometry.default' }
    })
    const appended = placeRenderControllerCopy({
      from: 'controller.render.llama',
      to: 'controller.render.mine',
      controller: { geometry: 'Geometry.default' },
      original: null,
      target: { path: created.path, text: original.text }
    })!
    expect(Object.keys(JSON.parse(appended.after).render_controllers)).toEqual([
      'controller.render.llama',
      'controller.render.mine'
    ])
    expect(
      placeRenderControllerCopy({
        from: 'controller.render.llama',
        to: 'controller.render.mine',
        controller: {},
        original: null,
        target: { path: created.path, text: appended.after }
      })
    ).toBeNull()
  })
})
