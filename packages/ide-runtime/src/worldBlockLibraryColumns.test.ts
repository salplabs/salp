import { expect, it } from 'vite-plus/test'
import type { WorldBlockLibrary } from '@salpland/protocol'
import { worldBlockLibraryFromColumns } from './worldBlockLibraryColumns'
import { worldBlockLibraryColumnsFromLibrary } from './worldBlockLibraryColumns.fixture'

it('round-trips world block catalogs through columnar packing', () => {
  const library: WorldBlockLibrary = {
    blocks: {
      'minecraft:stone': {
        identifier: 'minecraft:stone',
        texture: 'stone',
        faceTextures: { up: 'stone_top', down: 'stone' },
        source: 'vanilla' as const,
        supported: true
      },
      'demo:custom': {
        identifier: 'demo:custom',
        texture: null,
        faceTextures: { north: 'custom_side' },
        source: 'pack' as const,
        supported: false
      }
    },
    textures: {
      stone: 'textures/blocks/stone',
      stone_top: 'textures/blocks/stone_top',
      custom_side: 'textures/blocks/custom'
    },
    diagnostics: [],
    textureVariants: { stone: ['textures/blocks/stone', 'textures/blocks/stone_granite'] },
    variantStates: { stone_type: ['stone', 'granite'] },
    inventoryShapes: { 'minecraft:stone_slab': [[0, 0, 0, 16, 8, 16]] }
  }
  const columns = worldBlockLibraryColumnsFromLibrary(library)
  expect(columns.identifiers).toEqual(['minecraft:stone', 'demo:custom'])
  expect(columns.faceKeys).toEqual(['up', 'down', 'north'])
  expect(worldBlockLibraryFromColumns(columns)).toEqual(library)
})
