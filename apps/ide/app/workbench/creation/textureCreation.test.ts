import { describe, expect, it } from 'vitest'
import { textureCreateTargetForDirectory, textureCreateTargetForPath } from './textureCreateTarget'
import {
  appendAtlasTextureSource,
  createBlankTextureBytes,
  createBlankTextureSetMapBytes,
  createTextureSetSource,
  createTextureSetSourceForExistingTexture,
  normalizeTextureCreateInput,
  textureSetPathsForExistingTexture,
  textureCreateLocation,
  textureReferenceForPath
} from './textureCreation'
import { decodeImageBytes } from '~/shared/image/imageCodec'

const parseJsonc = (source: string) => JSON.parse(source) as unknown

describe('texture creation paths and targets', () => {
  it('infers nested namespaced item and block targets under the configured RP', () => {
    expect(textureCreateTargetForDirectory('RP/textures/astroexp/items')).toEqual({
      mode: 'item',
      directory: 'RP/textures/astroexp/items',
      resourceRoot: 'RP'
    })
    expect(
      textureCreateTargetForPath('RP/textures/astroexp/blocks/stone.png', 'file')
    ).toMatchObject({
      mode: 'block',
      directory: 'RP/textures/astroexp/blocks'
    })
  })

  it('uses custom resource-pack roots and normal mode elsewhere', () => {
    expect(
      textureCreateTargetForDirectory('assets/textures/items', { resourcePack: 'assets' }).mode
    ).toBe('item')
    expect(textureCreateTargetForDirectory('RP/ui').mode).toBe('normal')
    expect(textureReferenceForPath('assets/textures/astroexp/items/foo.png', 'assets')).toBe(
      'textures/astroexp/items/foo'
    )
  })

  it('takes a name typed as a path', () => {
    const item = {
      target: { mode: 'item', directory: 'RP/textures/items', resourceRoot: 'RP' },
      directory: 'RP/textures/items',
      name: 'x.png'
    }
    expect(textureCreateLocation('RP', 'textures/items/x.png', 'RP')).toEqual(item)
    expect(textureCreateLocation('RP/textures/items', 'x.png', 'RP')).toEqual(item)
    expect(textureCreateLocation('RP', 'x.png', 'RP').target.mode).toBe('normal')
    expect(() => textureCreateLocation('RP', '../x.png', 'RP')).toThrow('escapes')
  })

  it('allows normal paths anywhere but keeps linked paths under textures', () => {
    expect(() =>
      normalizeTextureCreateInput(
        {
          target: textureCreateTargetForDirectory('RP/textures/items'),
          directory: 'RP/custom',
          name: 'standalone',
          width: 16,
          height: 16,
          extension: 'png',
          linkJson: true,
          animated: false,
          frameCount: 1,
          ticksPerFrame: 10
        },
        'astroexp'
      )
    ).toThrow('textures folder')

    const normal = normalizeTextureCreateInput(
      {
        target: textureCreateTargetForDirectory('project-assets'),
        directory: 'project-assets/images',
        name: 'standalone',
        width: 16,
        height: 16,
        extension: 'png',
        linkJson: false,
        animated: false,
        frameCount: 1,
        ticksPerFrame: 10
      },
      'astroexp'
    )
    expect(normal.texturePath).toBe('project-assets/images/standalone.png')
  })
})

describe('texture creation normalization and JSON', () => {
  it('requires a texture name', () => {
    expect(() =>
      normalizeTextureCreateInput(
        {
          target: textureCreateTargetForDirectory('RP/textures/blocks'),
          name: '',
          width: 16,
          height: 16,
          extension: 'png',
          linkJson: true,
          animated: false,
          frameCount: 1,
          ticksPerFrame: 10
        },
        'astroexp'
      )
    ).toThrow('required')
  })

  it('encodes blank textures at the requested output dimensions', async () => {
    const bytes = await createBlankTextureBytes('RP/textures/blocks/blank.tga', 32, 48)
    const decoded = await decodeImageBytes('RP/textures/blocks/blank.tga', bytes)
    expect([decoded.width, decoded.height]).toEqual([32, 48])
    expect(decoded.data.every(value => value === 0)).toBe(true)
  })

  it('creates neutral defaults for connected Bedrock PBR maps', async () => {
    const normal = await decodeImageBytes(
      'RP/textures/blocks/stone_normal.tga',
      await createBlankTextureSetMapBytes('normal', 'RP/textures/blocks/stone_normal.tga', 1, 1)
    )
    const mer = await decodeImageBytes(
      'RP/textures/blocks/stone_mer.tga',
      await createBlankTextureSetMapBytes(
        'metalness_emissive_roughness',
        'RP/textures/blocks/stone_mer.tga',
        1,
        1
      )
    )
    expect([...normal.data]).toEqual([128, 128, 255, 255])
    expect([...mer.data]).toEqual([0, 0, 255, 255])
  })

  it('keeps rectangular static dimensions and calculates animated strip dimensions', () => {
    const staticTexture = normalizeTextureCreateInput(
      {
        target: textureCreateTargetForDirectory('RP/textures/blocks'),
        name: 'wide',
        width: 32,
        height: 16,
        extension: 'png',
        linkJson: true,
        animated: false,
        frameCount: 1,
        ticksPerFrame: 10
      },
      'astroexp'
    )
    expect([staticTexture.outputWidth, staticTexture.outputHeight]).toEqual([32, 16])
    expect(staticTexture.flipbookPath).toBeNull()

    const animatedTexture = normalizeTextureCreateInput(
      {
        target: textureCreateTargetForDirectory('RP/textures/astroexp/blocks'),
        name: 'lava',
        width: 16,
        height: 16,
        extension: 'tga',
        linkJson: true,
        animated: true,
        frameCount: 3,
        ticksPerFrame: 5
      },
      'astroexp'
    )
    expect([animatedTexture.outputWidth, animatedTexture.outputHeight]).toEqual([16, 48])
    expect(animatedTexture.atlasKey).toBe('astroexp_lava')
    expect(animatedTexture.textureReference).toBe('textures/astroexp/blocks/lava')
    expect(() =>
      normalizeTextureCreateInput(
        {
          target: textureCreateTargetForDirectory('RP/textures/blocks'),
          name: 'invalid',
          width: 32,
          height: 16,
          extension: 'png',
          linkJson: true,
          animated: true,
          frameCount: 2,
          ticksPerFrame: 10
        },
        'astroexp'
      )
    ).toThrow('square')
  })

  it('creates a modern texture-set document with linked map references', () => {
    const input = normalizeTextureCreateInput(
      {
        target: textureCreateTargetForDirectory('RP/textures/blocks'),
        name: 'stone',
        width: 16,
        height: 16,
        extension: 'png',
        linkJson: false,
        animated: false,
        frameCount: 1,
        ticksPerFrame: 10,
        textureSet: true,
        textureSetMaps: { normal: true, metalnessEmissiveRoughness: true }
      },
      'astroexp'
    )
    expect(input.textureSetPath).toBe('RP/textures/blocks/stone.texture_set.json')
    expect(JSON.parse(createTextureSetSource(input))).toEqual({
      format_version: '1.21.30',
      'minecraft:texture_set': {
        color: 'stone',
        normal: 'stone_normal',
        metalness_emissive_roughness: 'stone_mer'
      }
    })
  })

  it('provides the full color-strip dimensions for animated linked maps', () => {
    const animated = normalizeTextureCreateInput(
      {
        target: textureCreateTargetForDirectory('RP/textures/blocks'),
        name: 'animated_stone',
        width: 16,
        height: 16,
        extension: 'png',
        linkJson: true,
        animated: true,
        frameCount: 3,
        ticksPerFrame: 5,
        textureSet: true,
        textureSetMaps: { normal: true }
      },
      'astroexp'
    )
    expect([animated.outputWidth, animated.outputHeight]).toEqual([16, 48])
    expect(animated.textureSetMapPaths.normal).toContain('animated_stone_normal')
  })

  function wolfTexture() {
    return {
      target: textureCreateTargetForDirectory('RP/textures/entity'),
      directory: 'RP/textures/entity',
      name: 'wolf',
      width: 32,
      height: 32,
      extension: 'png' as const,
      linkJson: false,
      animated: false,
      frameCount: 1,
      ticksPerFrame: 10,
      textureSet: true
    }
  }

  it('supports texture sets for non-block resource-pack texture folders', () => {
    const entity = normalizeTextureCreateInput(
      {
        ...wolfTexture(),
        textureSetMaps: { metalnessEmissiveRoughness: true }
      },
      'astroexp'
    )
    expect(entity.textureSetPath).toBe('RP/textures/entity/wolf.texture_set.json')
    expect(entity.textureReference).toBe('textures/entity/wolf')
    expect(entity.textureSetMapPaths.metalness_emissive_roughness).toBe(
      'RP/textures/entity/wolf_mer.tga'
    )
  })

  it('uses TGA for every generated linked map while preserving the color extension', () => {
    const texture = normalizeTextureCreateInput(
      {
        ...wolfTexture(),
        textureSetMaps: {
          normal: true,
          metalnessEmissiveRoughnessSubsurface: true
        }
      },
      'astroexp'
    )

    expect(texture.texturePath).toBe('RP/textures/entity/wolf.png')
    expect(Object.values(texture.textureSetMapPaths)).toEqual([
      'RP/textures/entity/wolf_normal.tga',
      'RP/textures/entity/wolf_mers.tga'
    ])
  })

  it('rejects mutually exclusive texture-set layers', () => {
    const target = textureCreateTargetForDirectory('RP/textures/blocks')
    const base = {
      target,
      name: 'invalid_set',
      width: 16,
      height: 16,
      extension: 'png' as const,
      linkJson: false,
      animated: false,
      frameCount: 1,
      ticksPerFrame: 10,
      textureSet: true
    }
    expect(() =>
      normalizeTextureCreateInput(
        {
          ...base,
          textureSetMaps: { normal: true, heightmap: true }
        },
        'astroexp'
      )
    ).toThrow('normal map or a heightmap')
    expect(() =>
      normalizeTextureCreateInput(
        {
          ...base,
          textureSetMaps: {
            metalnessEmissiveRoughness: true,
            metalnessEmissiveRoughnessSubsurface: true
          }
        },
        'astroexp'
      )
    ).toThrow('either MER or MERS')
  })

  it('creates missing and source-preserving atlas entries', async () => {
    const missing = await appendAtlasTextureSource(
      null,
      'item',
      'astroexp_wand',
      'textures/astroexp/items/wand',
      'astroexp',
      parseJsonc
    )
    expect(JSON.parse(missing)).toMatchObject({
      resource_pack_name: 'astroexp',
      texture_name: 'atlas.items',
      texture_data: {
        astroexp_wand: { textures: 'textures/astroexp/items/wand' }
      }
    })

    const existing = '{\n  // keep this comment\n  "texture_data": {}\n}\n'
    const updated = await appendAtlasTextureSource(
      existing,
      'item',
      'astroexp_wand',
      'textures/astroexp/items/wand',
      'astroexp',
      async () => ({ texture_data: {} })
    )
    expect(updated).toContain('// keep this comment')
    expect(updated).toContain('"astroexp_wand"')
  })

  it('derives adjacent texture-set files for an existing texture', () => {
    const paths = textureSetPathsForExistingTexture('RP/textures/blocks/stone.png', {
      normal: true,
      heightmap: false,
      mer: true,
      mers: false
    })
    expect(paths).toEqual({
      textureSetPath: 'RP/textures/blocks/stone.texture_set.json',
      mapPaths: {
        normal: 'RP/textures/blocks/stone_normal.tga',
        metalness_emissive_roughness: 'RP/textures/blocks/stone_mer.tga'
      }
    })
    expect(
      JSON.parse(
        createTextureSetSourceForExistingTexture('RP/textures/blocks/stone.png', paths.mapPaths)
      )
    ).toEqual({
      format_version: '1.21.30',
      'minecraft:texture_set': {
        color: 'stone',
        normal: 'stone_normal',
        metalness_emissive_roughness: 'stone_mer'
      }
    })
  })
})
