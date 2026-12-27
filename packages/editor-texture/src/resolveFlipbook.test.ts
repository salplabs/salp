import { describe, expect, it, vi } from 'vite-plus/test'
import { resolveFlipbookForTexture } from './resolveFlipbook'

describe('resolveFlipbookForTexture', () => {
  it('reads only the flipbook files the index names for the texture', async () => {
    const readText = vi.fn(async () =>
      JSON.stringify([
        {
          flipbook_texture: 'textures/blocks/magma',
          atlas_tile: 'magma',
          frames: 6,
          ticks_per_frame: 10
        },
        { flipbook_texture: 'textures/blocks/water', atlas_tile: 'water', frames: 32 }
      ])
    )
    const requestLightningFind = vi.fn(async () => ['packs/res/textures/flipbook_textures.json'])
    const result = await resolveFlipbookForTexture('packs/res/textures/blocks/magma.png', 16, 96, {
      readText,
      requestLightningFind
    })
    expect(requestLightningFind).toHaveBeenCalledWith({
      fileType: 'flipbookTexture',
      cacheKey: 'texturePath',
      matches: ['packs/res/textures/blocks/magma.png'],
      fetchAll: true
    })
    expect(result.matches).toHaveLength(1)
    expect(result.active?.entry.atlas_tile).toBe('magma')
    expect(result.active?.layout.slotCount).toBe(6)
    expect(result.active?.heuristic).toBe(false)
  })

  it.each(['stone', 'stone.v2'])('keeps the authored flipbook name for %s.png', async name => {
    const result = await resolveFlipbookForTexture(`RP/textures/blocks/${name}.png`, 16, 32, {
      requestLightningFind: async () => ['RP/textures/flipbook_textures.json'],
      readText: async () =>
        JSON.stringify([
          { flipbook_texture: 'textures/blocks/stone.v2', atlas_tile: 'stone.v2' },
          { flipbook_texture: 'textures/blocks/stone', atlas_tile: 'stone' }
        ])
    })
    expect(result.matches.map(match => match.entry.atlas_tile)).toEqual([name])
  })

  it('reads the named files at once and keeps their order', async () => {
    const pending = new Map<string, (source: string) => void>()
    const result = resolveFlipbookForTexture('RP/textures/blocks/magma.png', 16, 96, {
      readText: path => new Promise(resolve => pending.set(path, resolve)),
      requestLightningFind: async () => [
        'RP/textures/flipbook_textures.json',
        'textures/flipbook_textures.json'
      ]
    })
    await vi.waitFor(() => expect(pending.size).toBe(2))
    pending.get('textures/flipbook_textures.json')!(
      JSON.stringify([{ flipbook_texture: 'RP/textures/blocks/magma', atlas_tile: 'outer' }])
    )
    pending.get('RP/textures/flipbook_textures.json')!(
      JSON.stringify([{ flipbook_texture: 'textures/blocks/magma', atlas_tile: 'pack' }])
    )
    expect((await result).matches.map(match => match.entry.atlas_tile)).toEqual(['pack', 'outer'])
  })

  it('never guesses flipbook files the index does not name', async () => {
    const readText = vi.fn(async () => '[]')
    const result = await resolveFlipbookForTexture('RP/textures/blocks/magma.png', 16, 16, {
      readText,
      requestLightningFind: vi.fn(async () => [])
    })
    expect(readText).not.toHaveBeenCalled()
    expect(result.active).toBeNull()
  })

  it("reads a vanilla texture's flipbook file at its release path", async () => {
    const pack = '__vanilla__/stable/1.21.0/abc/resource_pack/'
    const result = await resolveFlipbookForTexture(`${pack}textures/blocks/fire_0.png`, 16, 512, {
      readText: vi.fn(async () =>
        JSON.stringify([{ flipbook_texture: 'textures/blocks/fire_0', atlas_tile: 'fire_0' }])
      ),
      requestLightningFind: vi.fn(async () => [`${pack}textures/flipbook_textures.json`])
    })
    expect(result.active?.entry.atlas_tile).toBe('fire_0')
    expect(result.active?.jsonPath).toBe(`${pack}textures/flipbook_textures.json`)
  })

  it('treats a rejected lightning lookup as an optional metadata miss', async () => {
    const result = await resolveFlipbookForTexture('SP/pack_icon.png', 64, 64, {
      readText: vi.fn(async () => {
        throw new Error('not available')
      }),
      requestLightningFind: vi.fn(async () => {
        throw new Error('index unavailable')
      })
    })

    expect(result.active).toBeNull()
  })

  it('parses JSONC via async parseJsonc', async () => {
    const readText = vi.fn(
      async () => `[
      { "flipbook_texture": "textures/blocks/magma", "atlas_tile": "magma", "frames": 6, "ticks_per_frame": 10 }
    ]`
    )
    const parseJsonc = vi.fn(async (source: string) => {
      await Promise.resolve()
      return JSON.parse(source)
    })
    const result = await resolveFlipbookForTexture('RP/textures/blocks/magma.png', 16, 96, {
      readText,
      parseJsonc,
      requestLightningFind: vi.fn(async () => ['RP/textures/flipbook_textures.json'])
    })
    expect(parseJsonc).toHaveBeenCalled()
    expect(result.active?.entry.atlas_tile).toBe('magma')
    expect(result.active?.heuristic).toBe(false)
  })

  it('finds entries for tga flipbook textures', async () => {
    const readText = vi.fn(async () =>
      JSON.stringify([
        {
          flipbook_texture: 'textures/blocks/water',
          atlas_tile: 'water',
          frames: 4,
          ticks_per_frame: 8
        }
      ])
    )
    const result = await resolveFlipbookForTexture('RP/textures/blocks/water.tga', 16, 64, {
      readText,
      requestLightningFind: vi.fn(async () => ['RP/textures/flipbook_textures.json'])
    })
    expect(result.active?.entry.atlas_tile).toBe('water')
    expect(result.active?.layout.slotCount).toBe(4)
    expect(result.active?.heuristic).toBe(false)
  })

  it('falls back to heuristic strip detection', async () => {
    const result = await resolveFlipbookForTexture('RP/textures/blocks/custom.png', 16, 64, {
      readText: vi.fn(async () => {
        throw new Error('missing')
      }),
      requestLightningFind: vi.fn(async () => [])
    })
    expect(result.active?.heuristic).toBe(true)
    expect(result.active?.entry.frames).toEqual([0, 1, 2, 3])
    expect(result.active?.jsonPath).toBe('RP/textures/flipbook_textures.json')
  })

  it('returns null for static square textures', async () => {
    const result = await resolveFlipbookForTexture('RP/textures/blocks/stone.png', 16, 16, {
      readText: vi.fn(async () => {
        throw new Error('missing')
      }),
      requestLightningFind: vi.fn(async () => [])
    })
    expect(result.active).toBeNull()
  })
})
