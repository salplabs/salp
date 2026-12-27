import { describe, expect, it, vi } from 'vitest'
import {
  isBiomeTintAlbedoPath,
  loadBiomeTintCatalog,
  parseBiomeTintColor,
  parseBiomeTintDocument
} from './biomeTint'

describe('biome tint parsing', () => {
  it('parses modern direct and color-map client biome values', () => {
    const clientBiome = {
      'minecraft:client_biome': {
        description: { identifier: 'demo:marsh' },
        components: {
          'minecraft:grass_appearance': { color: '#123456' },
          'minecraft:foliage_appearance': { color: { color_map: 'swamp_foliage' } },
          'minecraft:water_appearance': { surface_color: '#abcdef' }
        }
      }
    }
    const tints = parseBiomeTintDocument(
      {
        format_version: '1.21.60',
        ...clientBiome
      },
      'RP/biomes/marsh.json'
    )

    expect(tints.map(tint => [tint.biomeId, tint.category])).toEqual([
      ['demo:marsh', 'grass'],
      ['demo:marsh', 'foliage'],
      ['demo:marsh', 'water']
    ])
    expect(tints[0]?.colorHex).toBe('#123456')
    expect(tints[1]?.approximate).toBe(true)
  })

  it('parses legacy water colors', () => {
    const tints = parseBiomeTintDocument(
      {
        biomes: { plains: { water_surface_color: '#336699' } }
      },
      'RP/biomes_client.json'
    )
    expect(tints[0]).toMatchObject({
      biomeId: 'plains',
      category: 'water',
      colorHex: '#336699',
      sourceKind: 'biomes_client'
    })
  })
})

describe('biome tint colors', () => {
  it('only allows color layers for manual TGA simulation', () => {
    expect(isBiomeTintAlbedoPath('RP/textures/blocks/leaves.tga')).toBe(true)
    expect(isBiomeTintAlbedoPath('RP/textures/blocks/leaves_normal.tga')).toBe(false)
    expect(isBiomeTintAlbedoPath('RP/textures/blocks/leaves_heightmap.tga')).toBe(false)
    expect(isBiomeTintAlbedoPath('RP/textures/blocks/leaves_mer.tga')).toBe(false)
    expect(isBiomeTintAlbedoPath('RP/textures/blocks/leaves_mers.tga')).toBe(false)
  })

  it('accepts hex, numeric, and channel-array values', () => {
    expect(parseBiomeTintColor('#abc')).toEqual({ r: 170, g: 187, b: 204 })
    expect(parseBiomeTintColor(0x123456)).toEqual({ r: 0x12, g: 0x34, b: 0x56 })
    expect(parseBiomeTintColor([1, 2, 3])).toEqual({ r: 1, g: 2, b: 3 })
  })
})

describe('biome tint catalog loading', () => {
  it('provides approximate vanilla fallback entries when the project has no biome files', async () => {
    const catalog = await loadBiomeTintCatalog({
      listFiles: () => [],
      readText: vi.fn(async () => ''),
      cacheKey: {},
      revision: { value: 1 }
    })

    const plainsGrass = catalog.tints.find(
      tint => tint.biomeId === 'minecraft:plains' && tint.category === 'grass'
    )
    expect(plainsGrass).toMatchObject({ sourceKind: 'vanilla', approximate: true })
    expect(catalog.tints.length).toBeGreaterThan(10)
  })

  it('keeps the built-in palette available without project text access', async () => {
    const catalog = await loadBiomeTintCatalog({})
    expect(catalog.tints.some(tint => tint.sourceKind === 'vanilla')).toBe(true)
    expect(catalog.files).toEqual([])
  })

  it('does not discover project files until a caller provides discovery access', async () => {
    const cacheKey = {}
    const revision = { value: 1 }
    const listFiles = vi.fn(() => ['RP/biomes_client.json'])
    const readText = vi.fn(async () =>
      JSON.stringify({
        biomes: { plains: { water_surface_color: '#123456' } }
      })
    )

    const fallback = await loadBiomeTintCatalog({ cacheKey, revision, readText })
    expect(fallback.tints.some(tint => tint.sourceKind === 'vanilla')).toBe(true)
    expect(listFiles).not.toHaveBeenCalled()

    const project = await loadBiomeTintCatalog({ cacheKey, revision, listFiles, readText })
    expect(listFiles).toHaveBeenCalledOnce()
    expect(
      project.tints.find(tint => tint.biomeId === 'plains' && tint.category === 'water')
    ).toMatchObject({ sourceKind: 'biomes_client', colorHex: '#123456' })
  })

  it('lets project-authored biome values override the vanilla fallback', async () => {
    const catalog = await loadBiomeTintCatalog({
      listFiles: () => ['RP/biomes_client.json'],
      readText: vi.fn(async () =>
        JSON.stringify({
          biomes: { plains: { water_surface_color: '#123456' } }
        })
      ),
      cacheKey: {},
      revision: { value: 1 }
    })

    const plainsWater = catalog.tints.find(
      tint => tint.biomeId === 'plains' && tint.category === 'water'
    )
    expect(plainsWater).toMatchObject({
      colorHex: '#123456',
      sourceKind: 'biomes_client',
      approximate: false
    })
  })

  it('reuses the catalog within one project revision', async () => {
    const readText = vi.fn(async () =>
      JSON.stringify({
        biomes: { plains: { water_surface_color: '#336699' } }
      })
    )
    const cacheKey = {}
    const revision = { value: 1 }
    const context = {
      listFiles: () => ['RP/biomes_client.json'],
      readText,
      cacheKey,
      revision
    }

    await loadBiomeTintCatalog(context)
    await loadBiomeTintCatalog(context)

    expect(readText).toHaveBeenCalledOnce()

    revision.value = 2
    await loadBiomeTintCatalog(context)
    expect(readText).toHaveBeenCalledTimes(2)
  })
})
