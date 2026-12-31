import { beforeAll, describe, expect, it } from 'vitest'
import {
  compileBedrockGeometry,
  compiledElements,
  compiledFaces
} from '@salplabs/model-viewer/core'
import type { BlockModelDefinition } from './blockModels'
import type { StudioBlock } from './studioTypes'
import { resolveVanillaBlockModel } from './vanillaBlockModels'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

beforeAll(loadVanillaModelFixture)

function block(name: string, states: Record<string, unknown> = {}): StudioBlock {
  return { name: name.includes(':') ? name : `minecraft:${name}`, states, version: 18168865 }
}

function resolve(name: string, states: Record<string, unknown> = {}): BlockModelDefinition {
  const result = resolveVanillaBlockModel(block(name, states))
  expect(result, name).not.toBeNull()
  return result!
}

function compile(name: string, states: Record<string, unknown> = {}) {
  return compileBedrockGeometry(resolve(name, states).geometry)
}

function bounds(name: string, states: Record<string, unknown> = {}) {
  const result = compile(name, states).bounds
  return {
    min: result.min.map(value => Math.round(value * 1000) / 1000 || 0),
    max: result.max.map(value => Math.round(value * 1000) / 1000 || 0)
  }
}

const COLORS = [
  '',
  'white_',
  'orange_',
  'magenta_',
  'light_blue_',
  'yellow_',
  'lime_',
  'pink_',
  'gray_',
  'light_gray_',
  'cyan_',
  'purple_',
  'blue_',
  'brown_',
  'green_',
  'red_',
  'black_'
]
const WOODS = [
  'wooden',
  'oak',
  'spruce',
  'birch',
  'jungle',
  'acacia',
  'dark_oak',
  'crimson',
  'warped',
  'mangrove',
  'bamboo',
  'cherry',
  'pale_oak'
]
const COPPERS = [
  '',
  'exposed_',
  'weathered_',
  'oxidized_',
  'waxed_',
  'waxed_exposed_',
  'waxed_weathered_',
  'waxed_oxidized_'
].map(prefix => `${prefix}copper`)

const VANILLA_TEXTURE = /^textures\/(?:blocks|entity)\/[\w/]+$/

function checkMaterials(definition: BlockModelDefinition) {
  const compiled = compileBedrockGeometry(definition.geometry)
  expect(compiled.diagnostics).toEqual([])
  expect(compiled.indices.length).toBeGreaterThan(0)
  expect(Array.from(compiled.positions).every(Number.isFinite)).toBe(true)
  for (const primitive of compiledFaces(compiled)) {
    const material = definition.materials[primitive.materialInstance ?? '*']
    expect(material, primitive.materialInstance ?? 'default material').toBeDefined()
    expect(material!.texture, material!.texture).toMatch(VANILLA_TEXTURE)
  }
  for (const uv of compiled.uvs) expect(uv).toBeGreaterThanOrEqual(0)
  for (const uv of compiled.uvs) expect(uv).toBeLessThanOrEqual(16)
}

describe('vanilla Bedrock block model catalog', () => {
  it('includes the dark outer frame and lid seam in chest face UVs', () => {
    const cubes = resolve('chest').geometry.bones![0]!.cubes!
    expect(cubes[0]!.uv).toMatchObject({ south: { uv: [0, 5], uv_size: [16, 11] } })
    expect(cubes[1]!.uv).toMatchObject({
      south: { uv: [0, 0], uv_size: [16, 5] },
      up: { uv: [16, 16], uv_size: [-16, -16] }
    })
  })
  it('uses the entity compiler and resolvable Bedrock materials for every supported family', () => {
    const samples = [
      ...['lantern', 'soul_lantern', ...COPPERS.map(name => `${name}_lantern`)].flatMap(name => [
        resolve(name),
        resolve(name, { hanging: true })
      ]),
      ...COLORS.flatMap(color => [
        resolve(`${color}candle`),
        resolve(`${color}candle`, { candles: 3, lit: true }),
        resolve(`${color}candle_cake`),
        resolve(`${color}candle_cake`, { lit: 1 })
      ]),
      ...Array.from({ length: 7 }, (_, bite_counter) => resolve('cake', { bite_counter })),
      ...[...WOODS, 'iron', ...COPPERS].flatMap(name => [
        resolve(`${name}_door`),
        resolve(`${name}_door`, { upper_block_bit: true, open_bit: true, door_hinge_bit: true })
      ]),
      ...[
        'trapdoor',
        ...WOODS.filter(name => name !== 'wooden').map(name => `${name}_trapdoor`),
        'iron_trapdoor',
        ...COPPERS.map(name => `${name}_trapdoor`)
      ].flatMap(name => [
        resolve(name),
        resolve(name, { open_bit: true }),
        resolve(name, { upside_down_bit: true })
      ]),
      ...['torch', 'redstone_torch', 'unlit_redstone_torch', 'soul_torch', 'copper_torch'].flatMap(
        name => [resolve(name), resolve(name, { torch_facing_direction: 'west' })]
      ),
      ...[
        'chain',
        'iron_chain',
        ...COPPERS.map(name => `${name}_chain`),
        'end_rod',
        'lightning_rod',
        'flower_pot'
      ].map(name => resolve(name)),
      ...[
        'chest',
        'trapped_chest',
        'ender_chest',
        ...COPPERS.map(name => `${name}_chest`),
        'ladder',
        'bed'
      ].map(name => resolve(name)),
      resolve('bed', { head_piece_bit: true }),
      ...WOODS.flatMap(name => [resolve(`${name}_button`), resolve(`${name}_pressure_plate`)]),
      ...[
        'stone_pressure_plate',
        'polished_blackstone_pressure_plate',
        'light_weighted_pressure_plate',
        'heavy_weighted_pressure_plate'
      ].map(name => resolve(name, { redstone_signal: 15 })),
      resolve('stone_button'),
      resolve('polished_blackstone_button'),
      resolve('oak_button', { button_pressed_bit: true })
    ]
    for (const definition of samples) checkMaterials(definition)
  })

  it('keeps full cubes and custom namespaces out of the vanilla catalog', () => {
    for (const name of [
      'stone',
      'sea_lantern',
      'pumpkin',
      'demo:lantern',
      'demo:oak_door',
      'demo:cake'
    ]) {
      expect(resolveVanillaBlockModel(block(name))).toBeNull()
    }
  })

  it('gives standing and hanging lanterns their body, cap and alpha-tested chain planes', () => {
    expect(bounds('lantern')).toEqual({ min: [-3, 0, -3], max: [3, 11, 3] })
    expect(bounds('lantern', { hanging: 1 })).toEqual({ min: [-3, 1, -3], max: [3, 16, 3] })
    const definition = resolve('soul_lantern', { hanging: true })
    const compiled = compileBedrockGeometry(definition.geometry)
    expect(compiled.elements.count).toBe(4)
    // The body and the cap; the chain's planes can lie either way.
    for (const side of ['north', 'east', 'south', 'west'])
      expect(
        compiledFaces(compiled).filter(face => face.direction === side).length
      ).toBeGreaterThanOrEqual(2)
    expect(definition.materials.lantern).toEqual({
      texture: 'textures/blocks/soul_lantern',
      renderMethod: 'alpha_test',
      firstFrame: true
    })
    const body = definition.geometry.bones![0]!.cubes![0]!
    expect(body.uv).toMatchObject({ north: { uv: [0, 2], uv_size: [6, 7] } })
  })

  it('cuts cake geometry and top UVs from the west and exposes the inner texture after each bite', () => {
    for (let bite_counter = 0; bite_counter <= 6; bite_counter++) {
      expect(bounds('cake', { bite_counter })).toEqual({
        min: [-7 + 2 * bite_counter, 0, -7],
        max: [7, 8, 7]
      })
      const compiled = compile('cake', { bite_counter })
      expect(
        compiledFaces(compiled).find(face => face.direction === 'west')?.materialInstance
      ).toBe(bite_counter ? 'inside' : 'side')
      const top = compiledFaces(compiled).find(face => face.direction === 'up')!
      const us = Array.from(
        compiled.uvs.slice(top.vertexStart * 2, (top.vertexStart + 4) * 2)
      ).filter((_, index) => index % 2 === 0)
      expect(Math.max(...us) - Math.min(...us)).toBe(14 - 2 * bite_counter)
    }
  })

  it('decodes the zero-based candle count and selects lit/color materials for candles on cake', () => {
    for (let candles = 0; candles < 4; candles++) {
      const compiled = compile('blue_candle', { candles })
      expect(
        compiledElements(compiled).filter(
          element => element.bounds.max[1] - element.bounds.min[1] > 1
        )
      ).toHaveLength(candles + 1)
      expect(compiled.elements.count).toBe((candles + 1) * 3)
      expect(compiled.bounds.max[1]).toBe(7)
    }
    const cake = resolve('red_candle_cake', { lit: true })
    expect(cake.materials.candle?.texture).toBe('textures/blocks/candles/red_candle_lit')
    expect(compileBedrockGeometry(cake.geometry).bounds).toEqual({
      min: [-7, 0, -7],
      max: [7, 15, 7]
    })
  })

  it('keeps both halves of each door aligned while rotating the panel for direction, open and hinge states', () => {
    const closed = [
      { min: [-8, 0, -8], max: [-5, 16, 8] },
      { min: [-8, 0, -8], max: [8, 16, -5] },
      { min: [5, 0, -8], max: [8, 16, 8] },
      { min: [-8, 0, 5], max: [8, 16, 8] }
    ]
    for (let direction = 0; direction < 4; direction++) {
      for (const upper_block_bit of [false, true]) {
        expect(bounds('wooden_door', { direction, upper_block_bit })).toEqual(closed[direction])
        expect(bounds('wooden_door', { direction, upper_block_bit, open_bit: true })).toEqual(
          closed[(direction + 1) % 4]
        )
        expect(
          bounds('wooden_door', {
            direction,
            upper_block_bit,
            open_bit: true,
            door_hinge_bit: true
          })
        ).toEqual(closed[(direction + 3) % 4])
      }
      expect(
        bounds('oak_door', {
          'minecraft:cardinal_direction': ['south', 'west', 'north', 'east'][direction]
        })
      ).toEqual(closed[direction])
    }
    expect(resolve('crimson_door', { upper_block_bit: true }).materials.top?.texture).toBe(
      'textures/blocks/huge_fungus/crimson_door_top'
    )
    expect(resolve('waxed_weathered_copper_door').materials.bottom?.texture).toBe(
      'textures/blocks/weathered_copper_door_bottom'
    )
    const left = compile('oak_door').uvs
    const right = compile('oak_door', { door_hinge_bit: true }).uvs
    expect(Array.from(left)).not.toEqual(Array.from(right))
  })

  it('uses the Bedrock trapdoor direction encoding and preserves the selected vertical half', () => {
    expect(bounds('trapdoor')).toEqual({ min: [-8, 0, -8], max: [8, 3, 8] })
    expect(bounds('trapdoor', { upside_down_bit: true })).toEqual({
      min: [-8, 13, -8],
      max: [8, 16, 8]
    })
    const open = [
      { min: [-8, 0, -8], max: [-5, 16, 8] },
      { min: [5, 0, -8], max: [8, 16, 8] },
      { min: [-8, 0, -8], max: [8, 16, -5] },
      { min: [-8, 0, 5], max: [8, 16, 8] }
    ]
    for (let direction = 0; direction < 4; direction++) {
      for (const upside_down_bit of [false, true])
        expect(bounds('trapdoor', { direction, open_bit: true, upside_down_bit })).toEqual(
          open[direction]
        )
    }
  })

  it('uses both Bedrock chain textures and turns the chain onto the selected axis', () => {
    for (const axis of ['x', 'y', 'z']) {
      const compiled = compile('chain', { pillar_axis: axis })
      expect(compiled.faces.count).toBe(4)
      expect(new Set(compiledFaces(compiled).map(face => face.materialInstance))).toEqual(
        new Set(['chain1', 'chain2'])
      )
      const longAxis = { x: 0, y: 1, z: 2 }[axis]!
      expect(compiled.bounds.max[longAxis]! - compiled.bounds.min[longAxis]!).toBeCloseTo(16)
    }
  })

  it('supports six-way rods, including Bedrock end rods’ reversed horizontal numbers', () => {
    for (let facing_direction = 0; facing_direction < 6; facing_direction++) {
      const rod = compile('end_rod', { facing_direction })
      const axis = facing_direction < 2 ? 1 : facing_direction < 4 ? 2 : 0
      expect(rod.bounds.max[axis]! - rod.bounds.min[axis]!).toBeCloseTo(16)
    }
    const south = compile('end_rod', { facing_direction: 2 })
    expect(compiledElements(south)[0]!.bounds.min[2]).toBeCloseTo(-8)
    const north = compile('end_rod', { facing_direction: 3 })
    expect(compiledElements(north)[0]!.bounds.max[2]).toBeCloseTo(8)
    expect(resolve('lightning_rod', { powered_bit: 1 }).materials.texture?.texture).toBe(
      'textures/blocks/lightning_rod_powered'
    )
  })

  it('uses inset chest geometry, separate halves of beds, wall ladders and pressed plates', () => {
    expect(bounds('chest')).toEqual({ min: [-7, 0, -7], max: [7, 14, 8] })
    expect(compile('chest').elements.count).toBe(3)
    expect(resolve('trapped_chest').materials.front?.texture).toBe(
      'textures/blocks/trapped_chest_front'
    )
    expect(resolve('ender_chest').materials.side?.texture).toBe('textures/blocks/ender_chest_side')
    expect(resolve('waxed_oxidized_copper_chest').materials.top?.texture).toBe(
      'textures/blocks/oxidized_copper_chest_inventory_top'
    )
    expect(bounds('bed')).toEqual({ min: [-8, 0, -8], max: [8, 9, 8] })
    const head = resolve('bed', { head_piece_bit: true })
    expect(head.materials.top?.texture).toBe('textures/blocks/bed_head_top')
    expect(compileBedrockGeometry(head.geometry).elements.count).toBe(3)
    for (const facing_direction of [2, 3, 4, 5]) {
      const ladder = compile('ladder', { facing_direction })
      expect(ladder.faces.count).toBe(2)
      const dimensions = ladder.bounds.max.map((value, axis) => value - ladder.bounds.min[axis]!)
      expect(dimensions.filter(size => size < 0.001)).toHaveLength(1)
    }
    expect(bounds('oak_pressure_plate')).toEqual({ min: [-7, 0, -7], max: [7, 1, 7] })
    expect(bounds('heavy_weighted_pressure_plate', { redstone_signal: 1 }).max[1]).toBe(0.5)
  })

  it('attaches tilted torches to the named wall and depresses buttons toward their support', () => {
    const west = bounds('torch', { torch_facing_direction: 'west' })
    const east = bounds('torch', { torch_facing_direction: 'east' })
    expect(west.max[0]).toBeLessThan(0)
    expect(east.min[0]).toBeGreaterThan(0)
    expect(bounds('oak_button', { facing_direction: 1 })).toEqual({
      min: [-3, 0, -2],
      max: [3, 2, 2]
    })
    expect(
      bounds('oak_button', { facing_direction: 0, button_pressed_bit: true }).min[1]
    ).toBeCloseTo(15, 1)
    expect(bounds('flower_pot')).toEqual({ min: [-3, 0, -3], max: [3, 6, 3] })
  })
})
