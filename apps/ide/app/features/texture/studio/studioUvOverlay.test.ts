import { createRoot, flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { ImageEditContext } from '~/workbench/preview/previewContext'
import { blockFaceFilter, createStudioUvOverlay, loadUvModels, uvRegions } from './studioUvOverlay'

const cube = (uv: unknown, extra = {}) => ({ origin: [0, 0, 0], size: [2, 4, 1], uv, ...extra })
const geometry = (identifier: string, cubes: unknown[], size: [number, number] = [16, 16]) => ({
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: { identifier, texture_width: size[0], texture_height: size[1] },
      bones: [{ name: 'body', cubes }]
    }
  ]
})
const files: Record<string, unknown> = {
  'RP/models/pig.geo.json': geometry('geometry.pig', [cube([0, 0])]),
  'RP/models/lamp.geo.json': geometry('geometry.lamp', [
    cube({
      north: { uv: [0, 0], uv_size: [8, 8] },
      up: { uv: [8, 8], uv_size: [-8, -8] },
      down: { uv: [8, 0], uv_size: [4, 4], material_instance: 'glass' }
    })
  ]),
  'BP/blocks/lamp.json': {
    'minecraft:block': {
      components: {
        'minecraft:material_instances': {
          '*': { texture: 'demo:lamp' },
          up: { texture: 'demo:lamp_top' },
          glass: { texture: 'demo:glass' }
        }
      },
      permutations: [
        { components: { 'minecraft:material_instances': { '*': { texture: 'demo:lamp_lit' } } } }
      ]
    }
  }
}
function context(owners: unknown[], seedIdentifiers: string[] = []): ImageEditContext {
  return {
    readBytes: async () => new Uint8Array(),
    readText: async (path: string) => JSON.stringify(files[path]),
    parseJsonc: (text: string) => JSON.parse(text),
    requestLightningFind: async () => [],
    requestModelAssets: vi.fn(async () => ({ seedKind: 'texture', seedIdentifiers, owners }))
  } as unknown as ImageEditContext
}
const owner = (kind: string, path: string, identifier: string, file: string | null) => ({
  kind,
  path,
  geometries: [{ identifier, path: file }]
})
const pig = owner('clientEntity', 'RP/entity/pig.json', 'geometry.pig', 'RP/models/pig.geo.json')
const lamp = owner('block', 'BP/blocks/lamp.json', 'geometry.lamp', 'RP/models/lamp.geo.json')

describe('the UVs over a texture', () => {
  it('outlines box UVs at the scale of an HD texture', async () => {
    const [model] = await loadUvModels(context([pig]), 'RP/textures/entity/pig.png')
    expect(model?.label).toBe('pig')
    const regions = uvRegions(model!, { width: 32, height: 32 })
    // A 2×4×1 box: depth 1, so north starts at (1, 1); doubled on a 2× texture.
    expect(regions.find(region => region.label === 'body north')).toEqual({
      x: 2,
      y: 2,
      width: 4,
      height: 8,
      label: 'body north'
    })
    expect(regions).toHaveLength(6)
  })

  it('measures UVs in the image itself when the geometry declares no texture size', async () => {
    files['RP/models/villager.geo.json'] = {
      format_version: '1.12.0',
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.villager' },
          bones: [{ name: 'body', cubes: [cube([0, 0])] }]
        }
      ]
    }
    const villager = owner(
      'clientEntity',
      'RP/entity/villager.json',
      'geometry.villager',
      'RP/models/villager.geo.json'
    )
    const [model] = await loadUvModels(context([villager]), 'RP/textures/entity/villager.png')
    const regions = uvRegions(model!, { width: 64, height: 64 })
    expect(regions.find(region => region.label === 'body north')).toMatchObject({
      x: 1,
      y: 1,
      width: 2,
      height: 4
    })
  })

  it('outlines only the block faces that draw the texture, mirrored ones too', async () => {
    const faces = async (key: string) => {
      const models = await loadUvModels(context([lamp], [key]), 'RP/textures/blocks/lamp.png')
      return models[0]?.faces.map(({ face, x, y, width }) => [face, x, y, width])
    }
    expect(await faces('lamp')).toEqual([['north', 0, 0, 8]])
    expect(await faces('lamp_top')).toEqual([['up', 0, 0, 8]])
    expect(await faces('glass')).toEqual([['down', 8, 0, 4]])
    expect(await faces('other')).toBeUndefined()
  })

  it('follows a material instance that names another', () => {
    const draws = blockFaceFilter(
      {
        'minecraft:block': {
          components: {
            'minecraft:material_instances': { '*': 'side', side: { texture: 'Stone' }, up: 'up' }
          }
        }
      },
      ['stone']
    )
    expect(draws({ face: 'north', materialInstance: null })).toBe(true)
    // A loop names no texture, so the face falls back to `*`.
    expect(draws({ face: 'up', materialInstance: null })).toBe(true)
  })

  it('leaves the files unparsed when a newer lookup took over', async () => {
    const source = { ...context([pig]), parseJsonc: vi.fn((text: string) => JSON.parse(text)) }
    const [overlay, dispose] = createRoot(end => [
      createStudioUvOverlay({
        path: () => 'RP/textures/entity/pig.png',
        context: () => source,
        size: () => ({ width: 16, height: 16 })
      }),
      end
    ])
    expect(await Promise.all([overlay.refresh(), overlay.refresh()])).toEqual([false, true])
    flush()
    expect(overlay.models().map(model => model.label)).toEqual(['pig'])
    expect(source.parseJsonc).toHaveBeenCalledOnce()
    dispose()
  })

  it('names shared texels once and picks between models', async () => {
    const source = context(
      [pig, lamp, owner('clientEntity', 'RP/entity/ghost.json', 'geometry.ghost', null)],
      ['lamp']
    )
    let overlay!: ReturnType<typeof createStudioUvOverlay>
    const dispose = createRoot(end => {
      overlay = createStudioUvOverlay({
        path: () => 'RP/textures/entity/pig.png',
        context: () => source,
        size: () => ({ width: 16, height: 16 })
      })
      return end
    })
    await overlay.refresh()
    flush()
    expect(overlay.models().map(model => model.label)).toEqual(['pig', 'lamp'])
    expect(overlay.missing()).toEqual([])
    expect(overlay.labelAt(1, 1)).toBe('body north')
    expect(overlay.labelAt(15, 15)).toBeNull()
    overlay.pick(overlay.models()[1]!.id)
    flush()
    expect(overlay.regions()).toHaveLength(1)
    overlay.setVisible(false)
    flush()
    expect(overlay.regions()).toEqual([])
    dispose()
  })

  it('names the geometry it would outline while no file has it', async () => {
    const ghost = owner('clientEntity', 'RP/entity/ghost.json', 'geometry.ghost', null)
    const [overlay, dispose] = createRoot(end => [
      createStudioUvOverlay({
        path: () => 'RP/textures/entity/ghost.png',
        context: () => context([ghost]),
        size: () => ({ width: 16, height: 16 })
      }),
      end
    ])
    await overlay.refresh()
    flush()
    expect(overlay.missing()).toEqual([{ kind: 'geometry', name: 'geometry.ghost' }])
    dispose()
  })
})
