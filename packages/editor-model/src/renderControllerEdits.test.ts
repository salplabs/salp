import { onTexts } from '@salpland/json-source/testing'
import { describe, expect, it } from 'vite-plus/test'
import {
  arrayName,
  renderControllerEdits,
  renderControllerFile,
  type RenderControllerRuleKey
} from './renderControllerEdits'
import * as renderControllers from './renderControllerEdits'
import { fieldLiteral } from './jsoncEdits'

const { duplicateRenderController } = onTexts(renderControllers)

const ID = 'controller.render.llama'
const source = `{
  "format_version": "1.8.0",
  "render_controllers": {
    // The body, in one of four coats.
    "controller.render.llama": {
      "arrays": {
        "textures": { "Array.skins": ["Texture.white", "Texture.brown", "Texture.gray"] }
      },
      "geometry": "Geometry.default",
      "textures": ["Array.skins[query.variant]"],
      "materials": [{ "*": "Material.default" }, { "chest*": "Material.chest" }],
      "part_visibility": [{ "*": true }, { "chest": "query.is_chested", "bag": "query.is_chested" }],
      "overlay_color": { "r": 1, "g": 0, "b": 0, "a": "query.hurt_time > 0 ? 0.5 : 0" }
    }
  }
}`
const editsOf = (id: string) => {
  const edits = renderControllerEdits(id)
  return {
    ...onTexts(edits),
    rules: (key: RenderControllerRuleKey) => onTexts(edits.rules(key))
  }
}
const edits = editsOf(ID)
const controller = (text: string) =>
  JSON.parse(text.replace(/\/\/.*$/gm, '')).render_controllers[ID]

describe('render controller edits', () => {
  it('reads what the controller draws, its arrays, rules in order and tints', () => {
    const model = edits.read(source)
    expect(model).toMatchObject({
      geometry: 'Geometry.default',
      textures: ['Array.skins[query.variant]'],
      arrays: {
        textures: [
          { name: 'Array.skins', entries: ['Texture.white', 'Texture.brown', 'Texture.gray'] }
        ],
        geometries: [],
        materials: []
      },
      materials: [
        { pattern: '*', value: 'Material.default' },
        { pattern: 'chest*', value: 'Material.chest' }
      ],
      partVisibility: [
        { pattern: '*', value: 'true' },
        { pattern: 'chest', value: 'query.is_chested' },
        { pattern: 'bag', value: 'query.is_chested' }
      ],
      colors: { overlay_color: { r: '1', g: '0', b: '0', a: 'query.hurt_time > 0 ? 0.5 : 0' } },
      uvAnim: null,
      lightColorMultiplier: null
    })
    expect(edits.read('{}').textures).toEqual([])
  })

  it('edits the geometry and texture layers, keeping comments', () => {
    let text = edits.setGeometry(source, 'Geometry.decor')!
    expect(controller(text).geometry).toBe('Geometry.decor')
    expect(text).toContain('// The body, in one of four coats.')
    text = edits.addTexture(text, 'Texture.decor')!
    text = edits.setTexture(text, 0, 'Array.skins[0]')!
    expect(controller(text).textures).toEqual(['Array.skins[0]', 'Texture.decor'])
    text = edits.moveTexture(text, 1, 0)!
    expect(controller(text).textures).toEqual(['Texture.decor', 'Array.skins[0]'])
    text = edits.removeTexture(text, 0)!
    expect(controller(text).textures).toEqual(['Array.skins[0]'])
    text = edits.setGeometry(text, '')!
    expect(controller(text).geometry).toBeUndefined()
    expect(edits.setTexture(text, 5, 'Texture.x')).toBeNull()
  })

  it('creates layers and arrays a controller does not have yet', () => {
    const bare = `{ "render_controllers": { "${ID}": {} } }`
    let text = edits.addTexture(bare, 'Texture.default')!
    text = edits.addArray(text, 'geometries', 'shapes', ['Geometry.default'])!
    expect(controller(text)).toEqual({
      textures: ['Texture.default'],
      arrays: { geometries: { 'Array.shapes': ['Geometry.default'] } }
    })
    // Array names are one namespace across groups.
    expect(edits.addArray(text, 'textures', 'Array.SHAPES')).toBeNull()
    expect(edits.addArray(text, 'textures', 'bad name')).toBeNull()
  })

  it('edits array entries and renames an array with every expression reading it', () => {
    let text = edits.addArrayEntry(source, 'textures', 'Array.skins', 'Texture.black')!
    text = edits.moveArrayEntry(text, 'textures', 'Array.skins', 3, 0)!
    text = edits.removeArrayEntry(text, 'textures', 'Array.skins', 3)!
    expect(controller(text).arrays.textures['Array.skins']).toEqual([
      'Texture.black',
      'Texture.white',
      'Texture.brown'
    ])
    text = edits.renameArray(text, 'textures', 'Array.skins', 'coats')!
    expect(Object.keys(controller(text).arrays.textures)).toEqual(['Array.coats'])
    expect(controller(text).textures).toEqual(['Array.coats[query.variant]'])
    text = edits.removeArray(text, 'textures', 'Array.coats')!
    expect(controller(text).arrays).toBeUndefined()
  })

  it('renames array references without editing literal names or extension fields', () => {
    const expression = "q.is_name_any('Array.skins') ? Array.skins[0] : Texture.default"
    const extension = { note: 'Array.skins[0]' }
    const text = renderControllerFile({
      [ID]: {
        ...controller(source),
        textures: [expression, 'v.array.skins + array.SKINS[1]', { expression, version: 12 }],
        extension
      }
    })
    const renamed = controller(edits.renameArray(text, 'textures', 'Array.skins', 'coats')!)
    const expected = "q.is_name_any('Array.skins') ? Array.coats[0] : Texture.default"
    expect.soft(renamed.extension).toEqual(extension)
    expect(renamed.textures).toEqual([
      expected,
      'v.array.skins + array.coats[1]',
      { expression: expected, version: 12 }
    ])
  })

  it('does not redirect a valid reference when repairing a malformed array name', () => {
    const text = renderControllerFile({
      [ID]: {
        arrays: { textures: { 'other.skins': [], 'Array.skins': ['Texture.base'] } },
        textures: ['Array.skins[0]']
      }
    })
    expect(
      controller(edits.renameArray(text, 'textures', 'other.skins', 'coats')!).textures
    ).toEqual(['Array.skins[0]'])
  })

  it('renames length reads and keeps escaped newlines inside literals', () => {
    const condition = "q.is_name_any('hi\\\nArray.skins')"
    const text = renderControllerFile({
      [ID]: {
        ...controller(source),
        textures: ['Array.skins[Array.skins.length-1]', condition + ' ? Texture.a : Array.skins[1]']
      }
    })
    const renamed = controller(edits.renameArray(text, 'textures', 'Array.skins', 'coats')!)
    expect(renamed.textures).toEqual([
      'Array.coats[Array.coats.length-1]',
      condition + ' ? Texture.a : Array.coats[1]'
    ])
  })

  it('keeps spaces around dots when renaming array and length reads', () => {
    const text = renderControllerFile({
      [ID]: {
        ...controller(source),
        textures: ['Array. skins[Array.skins. length-1]', 'v. Array.skins + Array.skins.\nlength']
      }
    })
    expect(
      controller(edits.renameArray(text, 'textures', 'Array.skins', 'coats')!).textures
    ).toEqual(['Array. coats[Array.coats. length-1]', 'v. Array.skins + Array.coats.\nlength'])
  })

  it('keeps array-like property paths after grouped expressions and indexes', () => {
    const textures = ['Array.skins[(v.opts).Array. skins]', 'v.opts[0]. Array.skins']
    const text = renderControllerFile({ [ID]: { ...controller(source), textures } })
    const next = edits.renameArray(text, 'textures', 'Array.skins', 'Array.coats')
    expect(controller(next!).textures).toEqual(['Array.coats[(v.opts).Array. skins]', textures[1]])
  })

  it('allows trimming the only declaration of an array', () => {
    const text = renderControllerFile({
      [ID]: {
        arrays: { textures: { ' Array.skins ': ['Texture.white'] } },
        textures: ['Array.skins[0]']
      }
    })
    const next = edits.renameArray(text, 'textures', ' Array.skins ', 'Array.skins')
    expect(next).not.toBeNull()
    expect(controller(next!).arrays.textures).toEqual({ 'Array.skins': ['Texture.white'] })
  })

  it('declines renaming an array when trimmed names are ambiguous', () => {
    const text = renderControllerFile({
      [ID]: {
        arrays: {
          textures: { ' Array.skins ': ['Texture.white'], 'Array.skins': ['Texture.gray'] }
        },
        textures: ['Array.skins[0]']
      }
    })
    expect(edits.renameArray(text, 'textures', ' Array.skins ', 'coats')).toBeNull()
  })

  it('rejects reordering when a grouped rule and an empty entry have matching counts', () => {
    const text = renderControllerFile({ [ID]: { materials: [{ a: 'one', b: 'two' }, {}] } })
    const rules = edits.rules('materials')
    expect.soft(rules.movable(text)).toBe(false)
    expect(rules.move(text, 0, 1)).toBeNull()
  })

  it('adds, edits, moves and removes rules in the order the game applies them', () => {
    let text = edits.rules('part_visibility').add(source, 'saddle', 'false')!
    expect(controller(text).part_visibility.at(-1)).toEqual({ saddle: false })
    // A rule in an object with others changes alone.
    text = edits.rules('part_visibility').setValue(text, 2, 'query.has_bag')!
    text = edits.rules('part_visibility').setPattern(text, 1, 'chest*')!
    expect(controller(text).part_visibility[1]).toEqual({
      'chest*': 'query.is_chested',
      bag: 'query.has_bag'
    })
    text = edits.rules('part_visibility').remove(text, 2)!
    expect(controller(text).part_visibility[1]).toEqual({ 'chest*': 'query.is_chested' })
    text = edits.rules('part_visibility').remove(text, 2)!
    expect(controller(text).part_visibility).toHaveLength(2)
    text = edits.rules('materials').move(text, 1, 0)!
    expect(controller(text).materials).toEqual([
      { 'chest*': 'Material.chest' },
      { '*': 'Material.default' }
    ])
    // Rules sharing an object move only once each has its own.
    expect(edits.rules('part_visibility').move(source, 2, 0)).toBeNull()
  })

  it('sets and clears tints, uv animation and lighting', () => {
    let text = edits.setColor(source, 'color', { r: '1', g: 'v.tint', b: '0.5', a: '1' })!
    expect(controller(text).color).toEqual({ r: 1, g: 'v.tint', b: 0.5, a: 1 })
    text = edits.setColor(text, 'overlay_color', null)!
    expect(controller(text).overlay_color).toBeUndefined()
    text = edits.setUvAnim(text, { offset: ['0', 'math.mod(q.life_time, 1)'], scale: ['1', '1'] })!
    expect(controller(text).uv_anim).toEqual({
      offset: [0, 'math.mod(q.life_time, 1)'],
      scale: [1, 1]
    })
    text = edits.setLightColorMultiplier(text, '2')!
    text = edits.setFlag(text, 'ignore_lighting', true)!
    expect(controller(text)).toMatchObject({ light_color_multiplier: 2, ignore_lighting: true })
    expect(edits.read(text).flags).toEqual({ ignore_lighting: true })
    text = edits.setFlag(text, 'ignore_lighting', null)!
    text = edits.setUvAnim(text, null)!
    expect(controller(text).ignore_lighting).toBeUndefined()
    expect(controller(text).uv_anim).toBeUndefined()
  })

  it('refuses edits to a controller the file does not have', () => {
    expect(editsOf('controller.render.none').addTexture(source, 'Texture.x')).toBeNull()
  })

  it('duplicates a controller under a new identifier and writes new files', () => {
    const text = duplicateRenderController(source, ID, 'controller.render.my_llama')!
    const copied = JSON.parse(text.replace(/\/\/.*$/gm, '')).render_controllers
    expect(copied['controller.render.my_llama']).toEqual(controller(source))
    expect(duplicateRenderController(text, ID, 'controller.render.my_llama')).toBeNull()
    expect(JSON.parse(renderControllerFile({ [ID]: {} }))).toEqual({
      format_version: '1.8.0',
      render_controllers: { [ID]: {} }
    })
  })

  it('writes numbers and booleans as literals and names arrays', () => {
    expect(fieldLiteral(' 0.5 ')).toBe(0.5)
    expect(fieldLiteral('true')).toBe(true)
    expect(fieldLiteral('q.is_baby')).toBe('q.is_baby')
    expect(arrayName('skins')).toBe('Array.skins')
    expect(arrayName('array.skins')).toBe('Array.skins')
    expect(arrayName('')).toBeNull()
  })
})
