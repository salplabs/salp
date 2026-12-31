import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VanillaVersion, WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import {
  requestBlockTextures as requestReleaseTextures,
  type BlockTextureBatch,
  type BlockTextureTiles
} from '@salplabs/ide-runtime/browser'
import {
  BLOCK_TEXTURE_TILE,
  createBlockTextureStore,
  maskedTintForFile,
  tintMaskedTexels,
  tintForTexture,
  turnTexels
} from './blockTextures'
import type { StudioBlock } from './studioTypes'
import { decodeImageBytes } from '~/shared/image/imageCodec'

const MISSING = 0xffffffff
const release: VanillaVersion = { edition: 'stable', version: '1.21.0', revision: 'a'.repeat(40) }

vi.mock('@salplabs/ide-runtime/browser', () => ({
  MISSING_BLOCK_TEXTURE: 0xffffffff,
  UNDECODED_BLOCK_TEXTURE: 0xfffffffe,
  vanillaQueries: { ready: Promise.resolve(), query: vi.fn() },
  requestBlockTextures: vi.fn()
}))
vi.mock('~/shared/preview/layeredFiles', () => ({
  previewRelease: vi.fn(async () => release),
  layeredFiles: (sources: object) => sources
}))
vi.mock('~/shared/image/imageCodec', () => ({ decodeImageBytes: vi.fn() }))

/** Tiles the service would answer: one per distinct answer, filled with its color. */
function tiles(files: Record<string, number | null>) {
  return async (batch: BlockTextureBatch): Promise<BlockTextureTiles> => {
    const tileFiles: string[] = []
    const colors: number[] = []
    const modes: string[] = []
    const references = [
      ...batch.frames.map(reference => [reference, 'frame'] as const),
      ...batch.sheets.map(reference => [reference, 'sheet'] as const)
    ]
    const indices = references.map(([reference, mode]) => {
      const color = files[reference]
      if (color === undefined || color === null) return MISSING
      const key = `RP/${reference}.png`
      const existing = tileFiles.findIndex((file, index) => file === key && modes[index] === mode)
      if (existing >= 0) return existing
      tileFiles.push(key)
      modes.push(mode)
      colors.push(color)
      return tileFiles.length - 1
    })
    const bytes = batch.tile * batch.tile * 4
    const pixels = new Uint8Array(tileFiles.length * bytes)
    colors.forEach((color, tile) => {
      for (let at = tile * bytes; at < (tile + 1) * bytes; at += 4)
        pixels.set([color >> 16, (color >> 8) & 0xff, color & 0xff, 255], at)
    })
    return {
      tile: batch.tile,
      files: tileFiles,
      indices: Uint32Array.from(indices),
      colors: Uint32Array.from(colors),
      pixels
    }
  }
}

const answer = (files: Record<string, number | null>) => vi.fn(tiles(files))

const library: WorldBlockLibrary = {
  blocks: {
    'minecraft:oak_leaves': {
      identifier: 'minecraft:oak_leaves',
      texture: 'leaves',
      faceTextures: {},
      source: 'vanilla',
      supported: true
    },
    'minecraft:stone': {
      identifier: 'minecraft:stone',
      texture: 'stone',
      faceTextures: {},
      source: 'vanilla',
      supported: true
    },
    'minecraft:air_like': {
      identifier: 'minecraft:air_like',
      texture: 'nothing',
      faceTextures: {},
      source: 'vanilla',
      supported: true
    }
  },
  textures: {
    leaves: 'textures/blocks/leaves_oak',
    stone: 'textures/blocks/stone',
    nothing: 'textures/blocks/nothing',
    sheet: 'textures/blocks/sheet'
  },
  diagnostics: []
}

const block = (name: string): StudioBlock => ({ name, states: {}, version: 1 })

function store(requestBlockTextures?: ReturnType<typeof answer>) {
  return createBlockTextureStore({
    context: () => (requestBlockTextures ? { requestBlockTextures } : null),
    library: () => library,
    libraryReady: () => null
  })
}

beforeEach(() => {
  vi.mocked(requestReleaseTextures).mockReset()
})

describe('block tints', () => {
  it('tints grayscale vanilla foliage and water', () => {
    expect(tintForTexture('textures/blocks/grass_top')).toBe('grass')
    expect(tintForTexture('textures/blocks/tallgrass')).toBe('grass')
    expect(tintForTexture('textures/blocks/leaves_oak_opaque')).toBe('foliage')
    expect(tintForTexture('textures/blocks/leaves_birch')).toBe('birch')
    expect(tintForTexture('textures/blocks/leaves_spruce_opaque')).toBe('spruce')
    expect(tintForTexture('textures/blocks/water_still_grey')).toBe('water')
  })

  it('leaves pre-colored and unrelated textures untouched', () => {
    expect(tintForTexture('textures/blocks/grass_side_carried')).toBe('none')
    expect(tintForTexture('textures/blocks/stone')).toBe('none')
    expect(tintForTexture('textures/blocks/water_still')).toBe('none')
  })
})

describe('alpha tint masks', () => {
  it("reads one from vanilla's grass side only", () => {
    expect(maskedTintForFile('textures/blocks/grass_side.tga')).toBe('grass')
    // A pack's opaque PNG has no mask, and carried textures are pre-colored.
    expect(maskedTintForFile('textures/blocks/grass_side.png')).toBe('none')
    expect(maskedTintForFile('textures/blocks/grass_side_carried.tga')).toBe('none')
    expect(maskedTintForFile('textures/blocks/stone.tga')).toBe('none')
  })

  it('keeps the dirt, colors the grass and leaves nothing transparent', () => {
    const texels = Uint8Array.from([150, 108, 74, 0, 100, 100, 100, 255])
    expect([...tintMaskedTexels(texels, 'grass')]).toEqual([150, 108, 74, 255, 57, 74, 35, 255])
  })
})

describe('batched block textures', () => {
  it('asks once for every face requested together and shares one texture per image', async () => {
    const request = answer({
      'textures/blocks/stone': 0x808080,
      'textures/blocks/leaves_oak': 0xffffff,
      'textures/blocks/nothing': null
    })
    const textures = store(request)
    const [up, north, leaves, nothing] = await Promise.all([
      textures.load(block('minecraft:stone'), 'up'),
      textures.load(block('minecraft:stone'), 'north'),
      textures.load(block('minecraft:oak_leaves'), 'up'),
      textures.load(block('minecraft:air_like'), 'up')
    ])
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]![0]).toEqual({
      frames: ['textures/blocks/stone', 'textures/blocks/leaves_oak', 'textures/blocks/nothing'],
      sheets: [],
      tile: BLOCK_TEXTURE_TILE
    })
    expect(up).toBe(north)
    expect(up?.size).toBe(BLOCK_TEXTURE_TILE)
    expect(up?.pixels.length).toBe(BLOCK_TEXTURE_TILE * BLOCK_TEXTURE_TILE * 4)
    expect([up?.path, up?.key, up?.tint, up?.color]).toEqual([
      'RP/textures/blocks/stone',
      'RP/textures/blocks/stone',
      'none',
      0x808080
    ])
    // Foliage is tinted by the plains color.
    expect(leaves?.tint).toBe('foliage')
    expect(leaves?.color).toBe(0x77ab2f)
    expect(nothing).toBeNull()
    // Answers are kept: asking again needs no request.
    await textures.load(block('minecraft:stone'), 'east')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('decodes model sheets whole and animation frames apart, under separate keys', async () => {
    const request = answer({ 'textures/blocks/sheet': 0x102030 })
    const textures = store(request)
    const [sheet, frame] = await Promise.all([
      textures.loadModel('sheet'),
      textures.loadModel('sheet', true)
    ])
    expect(request.mock.calls[0]![0]).toMatchObject({
      frames: ['textures/blocks/sheet'],
      sheets: ['textures/blocks/sheet']
    })
    expect(sheet?.key).toBe('model:RP/textures/blocks/sheet')
    expect(frame?.key).toBe('model:frame:RP/textures/blocks/sheet')
  })

  it('answers from the release alone without a project context', async () => {
    const serve = tiles({ 'textures/blocks/stone': 0x404040 })
    vi.mocked(requestReleaseTextures).mockImplementation((_queries, batch) => serve(batch))
    const texture = await store().load(block('minecraft:stone'), 'up')
    expect(texture?.color).toBe(0x404040)
    expect(vi.mocked(requestReleaseTextures).mock.calls[0]![1]).toMatchObject({
      vanilla: release
    })
  })

  it('rejects a failed request and retries it on the next ask', async () => {
    const request = answer({ 'textures/blocks/stone': 0x808080 })
    request.mockRejectedValueOnce(new Error('offline'))
    const textures = store(request)
    await expect(textures.load(block('minecraft:stone'), 'up')).rejects.toThrow('offline')
    expect((await textures.load(block('minecraft:stone'), 'up'))?.color).toBe(0x808080)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('drops answers that arrive after a clear', async () => {
    let finish: (() => void) | undefined
    const request = answer({ 'textures/blocks/stone': 0x808080 })
    const inner = request.getMockImplementation()!
    request.mockImplementationOnce(
      batch => new Promise(resolve => (finish = () => resolve(inner(batch))))
    )
    const textures = store(request)
    const stale = textures.load(block('minecraft:stone'), 'up')
    await Promise.resolve()
    await Promise.resolve()
    textures.clear()
    finish!()
    expect(await stale).toBeNull()
    expect(await textures.load(block('minecraft:stone'), 'up')).not.toBeNull()
  })
})

describe('client-decoded formats', () => {
  it('decodes the images the service leaves to the client through the layered reader', async () => {
    const readBytes = vi.fn(async () => new Uint8Array([9]))
    const requestBlockTextures = vi.fn(
      async (batch: BlockTextureBatch): Promise<BlockTextureTiles> => ({
        tile: batch.tile,
        files: ['RP/textures/blocks/photo.jpg', 'RP/textures/blocks/broken.webp'],
        indices: Uint32Array.from([0, 1]),
        colors: Uint32Array.from([0xfffffffe, 0xfffffffe]),
        pixels: new Uint8Array(2 * batch.tile * batch.tile * 4)
      })
    )
    // A 1×2 JPEG (a red top frame over a blue one) and an undecodable WebP.
    vi.mocked(decodeImageBytes).mockImplementation(async path => {
      if (path.endsWith('.webp')) throw new Error('undecodable')
      return {
        width: 1,
        height: 2,
        data: Uint8ClampedArray.from([255, 0, 0, 255, 0, 0, 255, 255])
      } as ImageData
    })
    const textures = createBlockTextureStore({
      context: () => ({ requestBlockTextures, readBytes }),
      library: () => ({
        ...library,
        textures: {
          ...library.textures,
          stone: 'textures/blocks/photo',
          leaves: 'textures/blocks/broken'
        }
      }),
      libraryReady: () => null
    })
    const [photo, broken] = await Promise.all([
      textures.load(block('minecraft:stone'), 'up'),
      textures.load(block('minecraft:oak_leaves'), 'up')
    ])
    expect(readBytes).toHaveBeenCalledWith('RP/textures/blocks/photo.jpg')
    // The first frame (the top square) fills the tile.
    expect(photo?.color).toBe(0xff0000)
    expect(Array.from(photo!.pixels.subarray(0, 4))).toEqual([255, 0, 0, 255])
    expect(Array.from(photo!.pixels.subarray(-4))).toEqual([255, 0, 0, 255])
    expect(broken).toBeNull()
  })
})

describe('turned texels', () => {
  // 2×2 texels numbered by their red channel: 0 1 / 2 3.
  const texels = Uint8Array.from([0, 0, 0, 255, 1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255])
  const reds = (pixels: Uint8Array) => [0, 1, 2, 3].map(index => pixels[index * 4])

  it('turns clockwise like a canvas rotation', () => {
    expect(reds(turnTexels(texels, 2, 0))).toEqual([0, 1, 2, 3])
    expect(reds(turnTexels(texels, 2, 1))).toEqual([2, 0, 3, 1])
    expect(reds(turnTexels(texels, 2, 2))).toEqual([3, 2, 1, 0])
    expect(reds(turnTexels(texels, 2, 3))).toEqual([1, 3, 0, 2])
  })
})

it.each([
  ['minecraft:stone_that_is_not', { kind: 'block', name: 'minecraft:stone_that_is_not' }],
  ['minecraft:air_like', { kind: 'block', name: 'minecraft:air_like' }],
  ['demo:gone', { kind: 'block', name: 'demo:gone' }],
  ['demo:lamp', { kind: 'texture', name: 'textures/blocks/lamp' }],
  ['demo:unlisted', { kind: 'texture', name: 'unlisted' }],
  ['demo:plain', null]
])('says what keeps a face of %s from being drawn', (name, missing) => {
  const project = (identifier: string, texture: string | null = null) => ({
    identifier,
    texture,
    faceTextures: {},
    source: 'pack' as const,
    supported: true
  })
  const textures = createBlockTextureStore({
    context: () => null,
    library: () => ({
      ...library,
      blocks: {
        ...library.blocks,
        'demo:lamp': project('demo:lamp', 'lamp'),
        'demo:unlisted': project('demo:unlisted', 'unlisted'),
        'demo:plain': project('demo:plain')
      },
      textures: { ...library.textures, lamp: 'textures/blocks/lamp' }
    }),
    libraryReady: () => null
  })
  expect(textures.missing(block(name), 'north')).toEqual(missing)
})
