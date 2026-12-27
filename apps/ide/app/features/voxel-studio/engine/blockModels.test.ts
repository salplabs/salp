import { beforeAll, describe, expect, it } from 'vitest'
import type { WorldBlockLibrary } from '@salpland/ide-runtime/protocol'
import {
  compileBedrockGeometry,
  compiledFaces,
  type BedrockGeometry
} from '@salpland/model-viewer/core'
import { Vector3 } from 'three'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'
import {
  blockConditionHolds,
  blockModelMaterial,
  blockPermutations,
  blockModelMatrix,
  resolveBlockModel,
  resolveCustomBlockModel,
  type BlockModelDefinition
} from './blockModels'

const block = (name = 'example:display', states: Record<string, unknown> = {}) => ({
  name,
  states,
  version: 18168865
})
const geometry: BedrockGeometry = {
  description: { identifier: 'geometry.display', texture_width: 32, texture_height: 16 },
  bones: [
    {
      name: 'base',
      pivot: [0, 8, 0],
      rotation: [0, 90, 0],
      cubes: [
        {
          origin: [-8, 0, -4],
          size: [16, 8, 8],
          uv: {
            north: { uv: [0, 0], uv_size: [16, 8], material_instance: 'body' },
            up: { uv: [16, 0], uv_size: [16, 8], material_instance: 'cap' }
          }
        }
      ]
    },
    {
      name: 'indicator',
      parent: 'base',
      pivot: [0, 8, 0],
      cubes: [{ origin: [-2, 8, -2], size: [4, 4, 4], uv: [0, 0] }]
    }
  ]
}

function library(): WorldBlockLibrary {
  return {
    blocks: {},
    textures: { display: 'textures/custom/display', cap: 'textures/custom/cap' },
    diagnostics: [],
    blockModels: {
      'example:display': {
        components: {
          'minecraft:geometry': 'geometry.display',
          'minecraft:material_instances': {
            '*': { texture: 'display', render_method: 'alpha_test' },
            body: '*',
            cap: { texture: 'cap', render_method: 'blend' }
          }
        }
      }
    },
    geometries: {
      'geometry.display': { format_version: '1.12.0', 'minecraft:geometry': [geometry] }
    }
  }
}

function requiredModel(result: BlockModelDefinition | null): BlockModelDefinition {
  expect(result).not.toBeNull()
  return result!
}

function point(model: BlockModelDefinition, value: [number, number, number]): number[] {
  return new Vector3(...value)
    .applyMatrix4(blockModelMatrix(model))
    .toArray()
    .map(coordinate => Math.round(coordinate * 1e6) / 1e6)
}

beforeAll(loadVanillaModelFixture)

describe('pack block models', () => {
  it('uses the entity compiler for rotated bones, rectangular texture UVs and multiple named materials', () => {
    const model = requiredModel(resolveCustomBlockModel(block(), library()))
    const compiled = compileBedrockGeometry(model.geometry)
    expect(compiled.textureSize).toEqual([32, 16])
    expect(compiled.bones[1]?.parentIndex).toBe(0)
    for (const [axis, value] of [-4, 0, -8].entries())
      expect(compiled.bounds.min[axis]).toBeCloseTo(value)
    for (const [axis, value] of [4, 12, 8].entries())
      expect(compiled.bounds.max[axis]).toBeCloseTo(value)
    expect(
      compiledFaces(compiled)
        .slice(0, 2)
        .map(face => face.materialInstance)
    ).toEqual(['cap', 'body'])
    expect(blockModelMaterial(model, 'body', 'north')).toEqual({
      texture: 'textures/custom/display',
      renderMethod: 'alpha_test',
      doubleSided: true
    })
    expect(blockModelMaterial(model, 'cap', 'up')).toEqual({
      texture: 'textures/custom/cap',
      renderMethod: 'blend'
    })
    expect(point(model, [0, 0, 0])).toEqual([8, 0, 8])
  })

  it('says which format the drawn geometry has, the current one for the built-in shapes', () => {
    const source = library()
    expect(resolveCustomBlockModel(block(), source)?.geometryFormat).toBe('1.12.0')
    source.blockModels!['example:display']!.components['minecraft:geometry'] =
      'minecraft:geometry.full_block'
    expect(resolveCustomBlockModel(block(), source)?.geometryFormat).toBe('1.21.130')
  })

  it('selects and merges matching permutations through the shared Molang evaluator', () => {
    const source = library()
    source.blockModels!['example:display']!.permutations = [
      {
        condition:
          "q.block_state('example:powered') && math.mod(q.block_state('example:rotation'), 2) == 1",
        components: {
          'minecraft:transformation': { rotation: [0, 90, 0], translation: [0.25, 0, 0] }
        }
      },
      {
        condition: "query.block_property('example:mode') == 'gold'",
        components: {
          'minecraft:material_instances': {
            '*': { texture: 'textures/custom/gold.png', render_method: 'opaque' }
          }
        }
      }
    ]
    const selected = requiredModel(
      resolveCustomBlockModel(
        block('example:display', {
          'example:powered': true,
          'example:rotation': 3,
          'example:mode': 'gold'
        }),
        source
      )
    )
    expect(selected.transform?.rotation).toEqual([0, 90, 0])
    expect(selected.materials['*']?.texture).toBe('textures/custom/gold')
    expect(selected.materials.body).toBeUndefined()
    expect(selected.materials.cap).toBeUndefined()
    expect(selected.geometry).toBe(geometry)
    const unselected = requiredModel(
      resolveCustomBlockModel(
        block('example:display', { 'example:powered': false, 'example:rotation': 3 }),
        source
      )
    )
    expect(unselected.transform).toBeUndefined()
    expect(unselected.materials['*']?.texture).toBe('textures/custom/display')
    expect(
      source.blockModels!['example:display']!.components['minecraft:transformation']
    ).toBeUndefined()
    expect(
      blockPermutations(
        block('example:display', { 'example:powered': false, 'example:mode': 'gold' }),
        source
      )
    ).toEqual([
      {
        index: 0,
        condition: expect.stringContaining('example:powered'),
        applies: false,
        components: ['minecraft:transformation']
      },
      {
        index: 1,
        condition: "query.block_property('example:mode') == 'gold'",
        applies: true,
        components: ['minecraft:material_instances']
      }
    ])
  })

  it('draws the item and embedded looks, or the placed one where none is declared', () => {
    const source = library()
    source.blockModels!['example:display']!.components['minecraft:item_visual'] = {
      geometry: 'geometry.display',
      material_instances: { '*': { texture: 'textures/custom/item.png' } }
    }
    const item = requiredModel(resolveCustomBlockModel(block(), source, 'item'))
    expect(item.materials['*']?.texture).toBe('textures/custom/item')
    expect(item.materials.body).toBeUndefined()
    const embedded = requiredModel(resolveCustomBlockModel(block(), source, 'embedded'))
    expect(embedded.materials['*']?.texture).toBe('textures/custom/display')
    expect(blockConditionHolds("q.block_state('example:visible')", block())).toBe(false)
    expect(
      blockConditionHolds(
        "q.block_state('example:visible')",
        block('example:display', { 'example:visible': true })
      )
    ).toBe(true)
  })

  it('evaluates bone visibility without deleting the parent transform or mutating source geometry', () => {
    const source = library()
    source.blockModels!['example:display']!.components['minecraft:geometry'] = {
      identifier: 'geometry.display',
      bone_visibility: { base: false, indicator: "q.block_state('example:visible')" }
    }
    const hidden = requiredModel(resolveCustomBlockModel(block(), source))
    expect(compileBedrockGeometry(hidden.geometry).indices).toHaveLength(0)
    const shown = requiredModel(
      resolveCustomBlockModel(block('example:display', { 'example:visible': 1 }), source)
    )
    const compiled = compileBedrockGeometry(shown.geometry)
    expect(compiled.bones[1]?.parentIndex).toBe(0)
    expect(compiled.faces.count).toBe(6)
    expect(geometry.bones?.[0]?.cubes).toHaveLength(1)
    expect(geometry.bones?.[1]?.cubes).toHaveLength(1)
  })

  it('resolves face mappings and material aliases with wildcard fallback for missing or cyclic names', () => {
    const source = library()
    source.blockModels!['example:display']!.components['minecraft:material_instances'] = {
      '*': { texture: 'display', render_method: 'alpha_test_single_sided' },
      north: 'cap',
      cap: { texture: 'cap', render_method: 'blend_to_opaque' },
      broken: 'unknown',
      cycle_a: 'cycle_b',
      cycle_b: 'cycle_a'
    }
    const model = requiredModel(resolveCustomBlockModel(block(), source))
    expect(blockModelMaterial(model, null, 'north')?.texture).toBe('textures/custom/cap')
    expect(blockModelMaterial(model, 'cap', 'up')?.renderMethod).toBe('blend')
    expect(blockModelMaterial(model, 'broken', 'south')?.texture).toBe('textures/custom/display')
    expect(blockModelMaterial(model, 'cycle_a', 'south')?.renderMethod).toBe('alpha_test')
  })

  it('preserves the different backface culling rules of Bedrock render methods', () => {
    const source = library()
    for (const [method, doubleSided, normalized] of [
      ['opaque', false, 'opaque'],
      ['double_sided', true, 'opaque'],
      ['alpha_test', true, 'alpha_test'],
      ['alpha_test_to_opaque', true, 'alpha_test'],
      ['alpha_test_single_sided', false, 'alpha_test'],
      ['alpha_test_single_sided_to_opaque', false, 'alpha_test'],
      ['blend', false, 'blend'],
      ['blend_to_opaque', false, 'blend']
    ] as const) {
      source.blockModels!['example:display']!.components['minecraft:material_instances'] = {
        '*': { texture: 'display', render_method: method }
      }
      const model = requiredModel(resolveCustomBlockModel(block(), source))
      expect(Boolean(model.materials['*']?.doubleSided), method).toBe(doubleSided)
      expect(model.materials['*']?.renderMethod, method).toBe(normalized)
    }
  })

  it('falls back cleanly when referenced geometry is unavailable', () => {
    const source = library()
    source.geometries = {}
    expect(resolveCustomBlockModel(block(), source)).toBeNull()
    expect(resolveBlockModel(block(), source)).toBeNull()
  })

  it('inherits the bones of a legacy child:parent geometry from another document', () => {
    const source = library()
    source.geometries = {
      'geometry.display:geometry.base': {
        format_version: '1.8.0',
        'geometry.display:geometry.base': {
          bones: [{ name: 'base', cubes: [{ origin: [-2, 8, -2], size: [4, 4, 4], uv: [0, 0] }] }]
        }
      },
      'geometry.base': {
        format_version: '1.8.0',
        'geometry.base': { texturewidth: 32, textureheight: 16, bones: geometry.bones }
      }
    }
    const model = requiredModel(resolveCustomBlockModel(block(), source))
    expect(model.geometry.description?.identifier).toBe('geometry.display')
    expect(compileBedrockGeometry(model.geometry).textureSize).toEqual([32, 16])
    expect(model.geometry.bones?.map(bone => [bone.name, bone.cubes?.length ?? 0])).toEqual([
      ['base', 2],
      ['indicator', 1]
    ])
  })

  it('supports legacy geometry documents and built-in full block geometry with face materials', () => {
    const source = library()
    source.geometries!['geometry.display'] = {
      format_version: '1.10.0',
      'geometry.display': { texturewidth: 64, textureheight: 32, bones: geometry.bones }
    }
    const legacy = requiredModel(resolveCustomBlockModel(block(), source))
    expect(compileBedrockGeometry(legacy.geometry).textureSize).toEqual([64, 32])
    source.blockModels!['example:display']!.components['minecraft:geometry'] =
      'minecraft:geometry.full_block'
    const fullBlock = requiredModel(resolveCustomBlockModel(block(), source))
    const compiled = compileBedrockGeometry(fullBlock.geometry)
    expect(compiled.faces.count).toBe(6)
    expect(point(fullBlock, compiled.bounds.min)).toEqual([0, 0, 0])
    expect(point(fullBlock, compiled.bounds.max)).toEqual([16, 16, 16])
  })
})

describe('block model transformations', () => {
  it('rotates around the voxel center and reflects Bedrock translation and rotation into viewer space', () => {
    const source = library()
    source.blockModels!['example:display']!.components['minecraft:transformation'] = {
      rotation: [90, 0, 0],
      translation: [0.25, 0.5, -0.25]
    }
    const model = requiredModel(resolveCustomBlockModel(block(), source))
    expect(point(model, [0, 8, 0])).toEqual([4, 16, 4])
    expect(point(model, [0, 16, 0])).toEqual([4, 16, -4])
  })

  it('applies scale before rotation, using independent authored pivot offsets', () => {
    const source = library()
    source.blockModels!['example:display']!.components['minecraft:transformation'] = {
      scale: [2, 1, 1],
      scale_pivot: [0.25, 0, 0],
      rotation: [0, 90, 0],
      rotation_pivot: [0, 0, 0]
    }
    const model = requiredModel(resolveCustomBlockModel(block(), source))
    expect(point(model, [-4, 8, 0])).toEqual([8, 8, 4])
    expect(point(model, [0, 8, 0])).toEqual([8, 8, 12])
  })
})
