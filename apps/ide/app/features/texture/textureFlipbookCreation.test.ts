import { describe, expect, it } from 'vitest'
import { textureCreateTargetForDirectory } from '~/shared/assets/textureCreateTarget'
import { normalizeTextureCreateInput } from '~/shared/assets/textureCreation'
import {
  appendFlipbookTextureSource,
  createFlipbookEntry,
  setFlipbookTextureSource
} from './textureFlipbookCreation'

describe('flipbook texture creation', () => {
  it('creates flipbook entries and rejects duplicate texture paths', () => {
    const input = normalizeTextureCreateInput(
      {
        target: textureCreateTargetForDirectory('RP/textures/astroexp/blocks'),
        name: 'spark',
        width: 16,
        height: 16,
        extension: 'png',
        linkJson: true,
        animated: true,
        frameCount: 4,
        ticksPerFrame: 10
      },
      'astroexp'
    )
    const entry = createFlipbookEntry(input)
    const source = appendFlipbookTextureSource(null, entry)
    expect(JSON.parse(source)).toEqual([
      expect.objectContaining({
        flipbook_texture: 'textures/astroexp/blocks/spark',
        atlas_tile: 'astroexp_spark',
        frames: [0, 1, 2, 3],
        ticks_per_frame: 10
      })
    ])
    expect(() => appendFlipbookTextureSource(source, entry)).toThrow('already exists')
    const other = {
      flipbook_texture: 'textures/astroexp/blocks/other',
      atlas_tile: 'astroexp_spark'
    }
    expect(() => appendFlipbookTextureSource(JSON.stringify([other]), entry)).toThrow('atlas tile')
  })

  const source = `[
  // Lava
  {
    "flipbook_texture": "textures/blocks/lava", // the still one
    "atlas_tile": "lava",
    "atlas_index": 2,
    "ticks_per_frame": 10,
    "future_metadata": { "keep": true }
  }
]
`
  const lava = {
    flipbook_texture: 'textures/blocks/lava',
    atlas_tile: 'lava',
    frames: [0, 1],
    ticks_per_frame: 20
  }

  it('updates the entry of a texture and keeps the rest of the file', () => {
    expect(setFlipbookTextureSource(source, lava)).toBe(
      source
        .replace('"ticks_per_frame": 10', '"ticks_per_frame": 20')
        .replace('{ "keep": true }', '{ "keep": true },\n    "frames": [0, 1]')
    )
  })

  it('changes the tile, index and variant together without losing the other fields', () => {
    const before = { ...lava, atlas_index: 2, atlas_tile_variant: 1, keep: true }
    const fields = {
      flipbook_texture: lava.flipbook_texture,
      atlas_tile: 'flowing_lava',
      atlas_index: 0,
      atlas_tile_variant: 3
    }
    const next = setFlipbookTextureSource(JSON.stringify([before]), fields)
    expect(JSON.parse(next)).toEqual([{ ...before, ...fields }])
  })

  it('adds a missing entry behind the others and keeps their comments', () => {
    const water = { ...lava, flipbook_texture: 'textures/blocks/water', atlas_tile: 'water' }
    const added = setFlipbookTextureSource(source, water)
    expect(added.startsWith(source.slice(0, source.lastIndexOf('\n]')))).toBe(true)
    expect(added).toContain('"textures/blocks/water"')
    expect(JSON.parse(setFlipbookTextureSource(null, water))).toEqual([water])
  })

  it.each(['{', '{}'])('refuses to change %s', broken => {
    expect(() => setFlipbookTextureSource(broken, lava)).toThrow('flipbook_textures.json')
  })
})
