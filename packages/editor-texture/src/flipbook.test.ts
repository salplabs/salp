import { describe, expect, it } from 'vite-plus/test'
import {
  computeFlipbookLayout,
  expandPlaybackSequence,
  extractFrameImageData,
  frameRect,
  flipbookLayoutIsReadOnly,
  heuristicFlipbookEntry,
  validateFlipbookLayout
} from './flipbook'
import {
  appendFlipbookFileEntry,
  flipbookEntryMatches,
  flipbookJsonPathFor,
  normalizeTexturePath,
  serializeFlipbookFile,
  updateFlipbookFileEntry
} from './flipbookFile'

describe('normalizeTexturePath', () => {
  it('strips RP prefix and extension', () => {
    expect(normalizeTexturePath('RP/textures/blocks/magma.png')).toBe('textures/blocks/magma')
    expect(normalizeTexturePath('project/RP/textures/blocks/magma.png')).toBe(
      'textures/blocks/magma'
    )
  })
})

describe('flipbook files', () => {
  it('sit in the textures folder of whichever pack holds the texture', () => {
    expect(flipbookJsonPathFor('packs/res/textures/blocks/magma.png')).toBe(
      'packs/res/textures/flipbook_textures.json'
    )
    expect(flipbookJsonPathFor('textures/blocks/magma.png')).toBe('textures/flipbook_textures.json')
    expect(flipbookJsonPathFor('SP/pack_icon.png')).toBeNull()
  })
})

describe('expandPlaybackSequence', () => {
  it('defaults to sequential slots', () => {
    expect(expandPlaybackSequence(undefined, 4)).toEqual([0, 1, 2, 3])
  })

  it('expands integer frame count', () => {
    expect(expandPlaybackSequence(3, 10)).toEqual([0, 1, 2])
  })

  it('uses explicit sequence', () => {
    expect(expandPlaybackSequence([0, 2, 1, 0], 4)).toEqual([0, 2, 1, 0])
  })
})

describe('computeFlipbookLayout', () => {
  it('computes vertical strip layout', () => {
    const layout = computeFlipbookLayout(16, 96, {
      flipbook_texture: 'textures/blocks/magma',
      frames: 6,
      replicate: 1
    })
    expect(layout.frameSize).toBe(16)
    expect(layout.slotCount).toBe(6)
    expect(layout.playbackSequence).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('preserves square source frames when replicate changes pixel sampling', () => {
    const layout = computeFlipbookLayout(16, 32, {
      flipbook_texture: 'textures/blocks/test',
      frames: 2,
      replicate: 2
    })
    expect(layout.frameSize).toBe(16)
    expect(layout.slotCount).toBe(2)
    expect(layout.replicate).toBe(2)
  })
})

describe('frameRect and extractFrameImageData', () => {
  it('extracts a frame slot from a strip', () => {
    const full = {
      data: new Uint8ClampedArray([
        255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 255, 255, 0, 255, 0, 0, 255, 255, 255, 255,
        0, 255, 128, 128, 128, 255, 128, 128, 128, 255
      ]),
      width: 2,
      height: 4
    } as ImageData
    const layout = computeFlipbookLayout(2, 4, { flipbook_texture: 't', frames: 2 })
    expect(frameRect(1, layout)).toEqual({ x: 0, y: 2, width: 2, height: 2 })
    const frame = extractFrameImageData(full, 1, layout)
    expect(frame.width).toBe(2)
    expect(frame.height).toBe(2)
    expect(Array.from(frame.data.slice(0, 4))).toEqual([0, 0, 255, 255])
  })
})

describe('validateFlipbookLayout', () => {
  it('keeps standard atlas metadata editable', () => {
    const entry = {
      flipbook_texture: 't',
      frames: [0, 1],
      atlas_tile: 'tile_a',
      atlas_index: 3,
      atlas_tile_variant: 2
    }
    const layout = computeFlipbookLayout(16, 32, entry)
    const warnings = validateFlipbookLayout(layout, entry)
    expect(warnings).toEqual([])
    expect(flipbookLayoutIsReadOnly(warnings)).toBe(false)
  })

  it('diagnoses legacy scalar frame counts as read-only schema data', () => {
    const entry = { flipbook_texture: 't', frames: 2 }
    const layout = computeFlipbookLayout(16, 32, entry)
    expect(validateFlipbookLayout(layout, entry).map(warning => warning.code)).toContain(
      'invalid_frames'
    )
  })

  it('warns when frames exceed slots', () => {
    const layout = computeFlipbookLayout(16, 32, {
      flipbook_texture: 't',
      frames: [0, 1, 2, 3]
    })
    const warnings = validateFlipbookLayout(layout)
    expect(warnings.some(warning => warning.code === 'slot_mismatch')).toBe(true)
  })

  it('diagnoses invalid dimensions, replication, and frame arrays', () => {
    const layout = computeFlipbookLayout(0, 0, {
      flipbook_texture: 't',
      replicate: 0,
      frames: [-1, 1.5]
    })
    const codes = validateFlipbookLayout(layout, {
      flipbook_texture: 't',
      replicate: 0,
      frames: [-1, 1.5]
    }).map(warning => warning.code)
    expect(codes).toContain('invalid_dimensions')
    expect(codes).toContain('invalid_replicate')
    expect(codes).toContain('invalid_frames')
  })

  it('diagnoses replicate values that are not Bedrock-supported multiples of two', () => {
    const entry = { flipbook_texture: 't', replicate: 3 }
    const layout = computeFlipbookLayout(16, 32, entry)
    expect(validateFlipbookLayout(layout, entry).map(warning => warning.code)).toContain(
      'invalid_replicate'
    )
    expect(layout.frameSize).toBe(16)
    expect(layout.slotCount).toBe(2)
  })

  it('marks every guessed or invalid layout read-only', () => {
    expect(flipbookLayoutIsReadOnly([{ code: 'slot_mismatch', message: 'bad' }])).toBe(true)
  })
})

describe('flipbook JSON helpers', () => {
  it("matches entries relative to their file's pack", () => {
    const file = 'packs/res/textures/flipbook_textures.json'
    const entry = (flipbook_texture: string) => ({ flipbook_texture })
    expect(
      flipbookEntryMatches(
        entry('textures/blocks/magma'),
        'packs/res/textures/blocks/magma.png',
        file
      )
    ).toBe(true)
    expect(
      flipbookEntryMatches(
        entry('textures/blocks/water.tga'),
        'packs/res/textures/blocks/water.tga',
        file
      )
    ).toBe(true)
    expect(
      flipbookEntryMatches(entry('textures/blocks/magma'), 'RP/textures/blocks/magma.png', file)
    ).toBe(false)
  })

  it('updates and appends entries', async () => {
    const source = serializeFlipbookFile([
      { flipbook_texture: 'textures/blocks/a', atlas_tile: 'a', ticks_per_frame: 10 }
    ])
    const updated = await updateFlipbookFileEntry(source, 0, {
      flipbook_texture: 'textures/blocks/a',
      atlas_tile: 'a',
      ticks_per_frame: 20,
      frames: 4
    })
    expect(JSON.parse(updated)[0].ticks_per_frame).toBe(20)
    const appended = await appendFlipbookFileEntry(updated, {
      flipbook_texture: 'textures/blocks/b',
      atlas_tile: 'b',
      frames: 2
    })
    expect(JSON.parse(appended)).toHaveLength(2)
  })

  it('preserves unknown flipbook metadata during targeted updates', async () => {
    const source = JSON.stringify([
      {
        flipbook_texture: 'textures/blocks/a',
        ticks_per_frame: 10,
        future_metadata: { keep: true }
      }
    ])
    const updated = await updateFlipbookFileEntry(source, 0, {
      flipbook_texture: 'textures/blocks/a',
      ticks_per_frame: 20
    })
    expect(JSON.parse(updated)[0]).toEqual({
      flipbook_texture: 'textures/blocks/a',
      ticks_per_frame: 20,
      future_metadata: { keep: true }
    })
  })

  it('parses JSONC when updating entries', async () => {
    const source = `[
      // block animation
      { "flipbook_texture": "textures/blocks/a", "atlas_tile": "a", "ticks_per_frame": 10 }
    ]`
    const parseJsonc = async (text: string) => JSON.parse(text.replace(/\/\/[^\n]*/g, ''))
    const updated = await updateFlipbookFileEntry(
      source,
      0,
      { flipbook_texture: 'textures/blocks/a', atlas_tile: 'a', ticks_per_frame: 20, frames: 4 },
      parseJsonc
    )
    expect(JSON.parse(updated)[0].ticks_per_frame).toBe(20)
  })

  it('saves atlas metadata changes as ordinary editable entry fields', async () => {
    const source = serializeFlipbookFile([
      {
        flipbook_texture: 'textures/blocks/a',
        frames: [0, 1],
        atlas_tile: 'a',
        atlas_index: 0,
        atlas_tile_variant: 0
      }
    ])
    const updated = await updateFlipbookFileEntry(source, 0, {
      flipbook_texture: 'textures/blocks/a',
      frames: [0, 1],
      atlas_tile: 'b',
      atlas_index: 2,
      atlas_tile_variant: 3
    })

    expect(JSON.parse(updated)[0]).toMatchObject({
      atlas_tile: 'b',
      atlas_index: 2,
      atlas_tile_variant: 3
    })
  })
})

describe('heuristicFlipbookEntry', () => {
  it('detects vertical strips', () => {
    expect(heuristicFlipbookEntry(16, 96)).toEqual({
      flipbook_texture: '',
      frames: [0, 1, 2, 3, 4, 5],
      ticks_per_frame: 10,
      replicate: 1
    })
    expect(heuristicFlipbookEntry(16, 16)).toBeNull()
  })
})
