import { describe, expect, it } from 'vitest'
import {
  normalizeTextureCreateInput,
  textureCreateTargetForDirectory
} from '~/shared/assets/textureCreation'
import { appendFlipbookTextureSource, createFlipbookEntry } from './textureFlipbookCreation'

const parseJsonc = (source: string) => JSON.parse(source) as unknown

describe('flipbook texture creation', () => {
  it('creates flipbook entries and rejects duplicate texture paths', async () => {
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
    const source = await appendFlipbookTextureSource(null, entry, parseJsonc)
    expect(JSON.parse(source)).toEqual([
      expect.objectContaining({
        flipbook_texture: 'textures/astroexp/blocks/spark',
        atlas_tile: 'astroexp_spark',
        frames: [0, 1, 2, 3],
        ticks_per_frame: 10
      })
    ])
    await expect(appendFlipbookTextureSource(source, entry, parseJsonc)).rejects.toThrow(
      'already exists'
    )
    await expect(
      appendFlipbookTextureSource(
        JSON.stringify([
          {
            flipbook_texture: 'textures/astroexp/blocks/other',
            atlas_tile: 'astroexp_spark'
          }
        ]),
        entry,
        parseJsonc
      )
    ).rejects.toThrow('atlas tile')
  })
})
