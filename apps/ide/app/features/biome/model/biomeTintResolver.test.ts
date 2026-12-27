import { describe, expect, it, vi } from 'vitest'
import {
  biomeTintCategory,
  inferBiomeTintCategory,
  resolveBiomeTints,
  tintMethodCategory,
  type BiomeTints,
  type BiomeTintUsage
} from './biomeTintResolver'

function usage(tintMethod: BiomeTintUsage['tintMethod'], materialInstance = '*'): BiomeTintUsage {
  return {
    blockIdentifier: 'demo:block',
    blockPath: 'BP/blocks/block.json',
    materialInstance,
    atlasKey: 'custom',
    texturePath: 'RP/textures/blocks/custom.png',
    tintMethod,
    sourcePointer: `/minecraft:block/components/minecraft:material_instances/${materialInstance}`
  }
}

const tints = (value: Partial<BiomeTints>): BiomeTints => ({ atlasKeys: [], usages: [], ...value })

describe('biome tint usage resolver', () => {
  it('infers categories from vanilla texture identifiers and paths', () => {
    expect(inferBiomeTintCategory('RP/textures/blocks/grass_block.png')).toBe('grass')
    expect(inferBiomeTintCategory('RP/textures/blocks/oak_leaves.png')).toBe('foliage')
    expect(inferBiomeTintCategory('RP/textures/blocks/dead_bush.png')).toBe('dry_foliage')
    expect(inferBiomeTintCategory('RP/textures/blocks/water_still.png')).toBe('water')
  })

  it('asks the layered index once per texture and revision', async () => {
    const answer = tints({
      atlasKeys: [{ key: 'grass', texture: 'RP/textures/blocks/grass.png' }],
      usages: [usage('grass')]
    })
    const requestBiomeTints = vi.fn(async () => answer)
    const context = { requestBiomeTints, cacheKey: {}, revision: { value: 3 } }

    await expect(resolveBiomeTints(context, 'RP/textures/blocks/grass.png')).resolves.toBe(answer)
    await resolveBiomeTints(context, 'RP/textures/blocks/grass.png')
    expect(requestBiomeTints).toHaveBeenCalledOnce()
    expect(requestBiomeTints).toHaveBeenCalledWith('RP/textures/blocks/grass.png')

    context.revision.value = 4
    await resolveBiomeTints(context, 'RP/textures/blocks/grass.png')
    expect(requestBiomeTints).toHaveBeenCalledTimes(2)
  })

  it('answers nothing while the index is unavailable, and asks again later', async () => {
    const requestBiomeTints = vi
      .fn<(path: string) => Promise<BiomeTints>>()
      .mockRejectedValueOnce(new Error('index warming up'))
      .mockResolvedValue(tints({ usages: [usage('water')] }))
    const context = { requestBiomeTints, cacheKey: {}, revision: { value: 1 } }

    await expect(resolveBiomeTints(context, 'grass.png')).resolves.toEqual(tints({}))
    await expect(resolveBiomeTints(context, 'grass.png')).resolves.toEqual(
      tints({ usages: [usage('water')] })
    )
    await expect(resolveBiomeTints({}, 'grass.png')).resolves.toEqual(tints({}))
  })

  it('prefers a single exact category over atlas key and path inference', () => {
    expect(
      biomeTintCategory('RP/textures/blocks/grass.png', tints({ usages: [usage('water')] }))
    ).toBe('water')
    expect(
      biomeTintCategory(
        'RP/textures/blocks/grass.png',
        tints({ usages: [usage('water'), usage('grass', 'up')] })
      )
    ).toBeNull()
  })

  it('falls back to the terrain atlas key, then the path', () => {
    expect(
      biomeTintCategory(
        'RP/textures/blocks/custom_surface.png',
        tints({
          atlasKeys: [{ key: 'grass_block', texture: 'RP/textures/blocks/custom_surface.png' }]
        })
      )
    ).toBe('grass')
    expect(biomeTintCategory('RP/textures/blocks/oak_leaves.png', tints({}))).toBe('foliage')
    expect(tintMethodCategory('birch_foliage')).toBe('foliage')
  })
})
