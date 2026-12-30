import { onTexts } from '@salpland/json-source/testing'
import { describe, expect, it } from 'vite-plus/test'
import { type BlockVisual, blockVisuals, isFlowerPottable, readBlockVisual } from './blockVisuals'
import * as visuals from './blockVisuals'

const blockVisualEdits = (visual: BlockVisual) => onTexts(visuals.blockVisualEdits(visual))
const { addFlowerPottable, moveBlockPermutation } = onTexts(visuals)

const source = `{
  "format_version": "1.26.0",
  "minecraft:block": {
    "description": { "identifier": "demo:lantern", "states": { "demo:lit": [false, true] } },
    // Unlit by default.
    "components": {
      "minecraft:geometry": "geometry.lantern",
      "minecraft:material_instances": {
        "*": { "texture": "lantern", "render_method": "alpha_test" },
        "north": "*"
      },
      "minecraft:item_visual": {
        "geometry": "minecraft:geometry.full_block",
        "material_instances": { "*": { "texture": "lantern_item" } }
      }
    },
    "permutations": [
      { "condition": "q.block_state('demo:lit')", "components": { "minecraft:material_instances": { "*": { "texture": "lantern_lit" } } } },
      { "condition": "true", "components": { "minecraft:light_emission": 15 } }
    ]
  }
}`
const parse = (value: string) => JSON.parse(value.replace(/\/\/.*$/gm, ''))
const components = (value: string) => parse(value)['minecraft:block'].components

describe('block visuals', () => {
  it('lists the placed look, the permutations changing it, the item and embedded looks', () => {
    const visuals = blockVisuals(parse(source))
    expect(visuals.map(visual => [visual.id, visual.declared])).toEqual([
      ['placed', true],
      ['permutation:0', true],
      ['item', true],
      ['embedded', false]
    ])
    expect(visuals[1]!.condition).toBe("q.block_state('demo:lit')")
    expect(readBlockVisual(visuals[0]!, parse(source))).toEqual({
      geometry: 'geometry.lantern',
      boneVisibility: [],
      materials: [
        {
          key: '*',
          alias: null,
          texture: 'lantern',
          renderMethod: 'alpha_test',
          tintMethod: null,
          ambientOcclusion: null,
          flags: {}
        },
        {
          key: 'north',
          alias: '*',
          texture: null,
          renderMethod: null,
          tintMethod: null,
          ambientOcclusion: null,
          flags: {}
        }
      ]
    })
    expect(readBlockVisual(visuals[2]!, parse(source)).geometry).toBe(
      'minecraft:geometry.full_block'
    )
  })

  it('edits geometry and bone visibility, turning a geometry name into an object', () => {
    const [placed] = blockVisuals(parse(source))
    const edits = blockVisualEdits(placed!)
    const boneVisibility = onTexts(edits.boneVisibility)
    let next = boneVisibility.add(source, 'chain', "q.block_state('demo:lit')")!
    expect(components(next)['minecraft:geometry']).toEqual({
      identifier: 'geometry.lantern',
      bone_visibility: { chain: "q.block_state('demo:lit')" }
    })
    expect(next).toContain('// Unlit by default.')
    next = edits.setGeometry(next, 'geometry.lantern_hanging')!
    expect(components(next)['minecraft:geometry'].identifier).toBe('geometry.lantern_hanging')
    next = boneVisibility.setValue(next, 0, 'false')!
    expect(components(next)['minecraft:geometry'].bone_visibility).toEqual({ chain: false })
  })

  it('renames direct aliases only within the edited visual', () => {
    const edits = blockVisualEdits(blockVisuals(parse(source))[0]!)
    const before = source
      .replace('"north": "*"', '"north": "*", "side": "*", "up": "side"')
      .replace('"lantern_item" }', '"lantern_item" }, "up": "*"')
    const after = components(edits.renameMaterial(before, '*', ' shell ')!)
    expect(after['minecraft:material_instances']).toEqual({
      shell: { texture: 'lantern', render_method: 'alpha_test' },
      north: 'shell',
      side: 'shell',
      up: 'side'
    })
    expect(after['minecraft:item_visual']).toEqual(components(before)['minecraft:item_visual'])
  })

  it('copies the complete material at the end of an alias chain', () => {
    const edits = blockVisualEdits(blockVisuals(parse(source))[0]!)
    const chained = source.replace('"north": "*"', '"north": "side", "side": "*"')
    const own = components(edits.setMaterialAlias(chained, 'north', null)!)[
      'minecraft:material_instances'
    ]
    expect(own.north).toEqual({ texture: 'lantern', render_method: 'alpha_test' })
    expect(own.side).toBe('*')
  })

  it('adds, edits, aliases and removes material instances', () => {
    const [placed] = blockVisuals(parse(source))
    const edits = blockVisualEdits(placed!)
    let next = edits.addMaterial(source, 'up', { texture: 'lantern_top' })!
    expect(edits.addMaterial(next, 'up', {})).toBeNull()
    next = edits.setMaterialField(next, 'up', 'tint_method', 'grass')!
    next = edits.setMaterialField(next, '*', 'render_method', undefined)!
    // An alias takes no fields until it has its own instance: a copy of what it reused.
    expect(edits.setMaterialField(next, 'north', 'texture', 'x')).toBeNull()
    next = edits.setMaterialAlias(next, 'north', null)!
    next = edits.renameMaterial(next, 'up', 'top')!
    next = edits.removeMaterial(next, 'top')!
    next = edits.setMaterialAlias(next, 'north', '*')!
    expect(components(next)['minecraft:material_instances']).toEqual({
      '*': { texture: 'lantern' },
      north: '*'
    })
  })

  it("edits a permutation's condition and order", () => {
    const visual = blockVisuals(parse(source))[1]!
    let next = blockVisualEdits(visual).setCondition(source, "q.block_state('demo:lit') == 1")!
    expect(parse(next)['minecraft:block'].permutations[0].condition).toBe(
      "q.block_state('demo:lit') == 1"
    )
    next = moveBlockPermutation(next, 1, 0)!
    expect(parse(next)['minecraft:block'].permutations[0].components).toEqual({
      'minecraft:light_emission': 15
    })
    expect(blockVisualEdits(blockVisuals(parse(source))[0]!).setCondition(source, 'x')).toBeNull()
  })

  it('gives an item or embedded visual its own copy of the placed look, and a pot', () => {
    const embedded = blockVisuals(parse(source)).find(visual => visual.id === 'embedded')!
    const next = blockVisualEdits(embedded).adoptPlaced(source)!
    expect(components(next)['minecraft:embedded_visual']).toEqual({
      geometry: 'geometry.lantern',
      material_instances: components(source)['minecraft:material_instances']
    })
    expect(blockVisualEdits(embedded).adoptPlaced(next)).toBeNull()
    expect(isFlowerPottable(parse(next))).toBe(false)
    expect(isFlowerPottable(parse(addFlowerPottable(next)!))).toBe(true)
  })
})
