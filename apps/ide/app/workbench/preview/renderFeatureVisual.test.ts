import { describe, expect, it, vi } from 'vitest'
import { cropTextureRegion, particleTextureRegion } from './featureTextures'
import { renderFeatureVisual, type FeatureVisualRenderer } from './renderFeatureVisual'

const image = (tag: number) =>
  ({ width: 1, height: 1, data: new Uint8ClampedArray([tag, 0, 0, 255]) }) as unknown as ImageData

function renderer(files: Record<string, number>): FeatureVisualRenderer {
  return {
    readBytes: async path => (path in files ? new Uint8Array([files[path]!]) : null),
    decode: async (_path, bytes) => image(bytes[0]!),
    encodePng: async value => new Uint8Array([value.data[0]!]),
    parseJsonc: async text => JSON.parse(text)
  }
}

const owner = {
  path: 'RP/attachables/bow.json',
  kind: 'attachable',
  geometries: [],
  texturePaths: ['RP/textures/entity/bow.png'],
  // Index answers are final paths: the file as it exists, extension included.
  iconTexturePath: 'RP/textures/items/bow.png',
  animationIdentifiers: [],
  animationPaths: [],
  unresolvedAnimationIdentifiers: [],
  animationControllerPaths: [],
  renderControllerIdentifiers: [],
  renderControllerPaths: [],
  unresolvedRenderControllerIdentifiers: []
}

describe('renderFeatureVisual', () => {
  it('draws a model, else its item icon, never its UV sheet', async () => {
    const files = { 'RP/textures/items/bow.png': 2, 'RP/textures/entity/bow.png': 3 }
    const model = { type: 'model' as const, owner }
    expect(
      await renderFeatureVisual(model, { ...renderer(files), renderModel: async () => image(1) })
    ).toEqual(new Uint8Array([1]))
    expect(
      await renderFeatureVisual(model, { ...renderer(files), renderModel: async () => null })
    ).toEqual(new Uint8Array([2]))
    expect(await renderFeatureVisual(model, renderer({ 'RP/textures/entity/bow.png': 3 }))).toBe(
      null
    )
  })

  it("crops a sprite to its frame source's billboard", async () => {
    const particle = JSON.stringify({
      particle_effect: {
        components: {
          'minecraft:particle_appearance_billboard': {
            uv: { texture_width: 2, texture_height: 1, uv: [1, 0], uv_size: [1, 1] }
          }
        }
      }
    })
    const files: Record<string, Uint8Array> = {
      'RP/textures/particle/spark.png': new Uint8Array([1]),
      'RP/particles/spark.json': new TextEncoder().encode(particle)
    }
    const sheet = {
      width: 2,
      height: 1,
      data: new Uint8ClampedArray([1, 0, 0, 255, 7, 0, 0, 255])
    } as unknown as ImageData
    const draw = {
      ...renderer({}),
      readBytes: async (path: string) => files[path] ?? null,
      decode: async () => sheet
    }
    expect(
      await renderFeatureVisual(
        {
          type: 'sprite',
          texturePath: 'RP/textures/particle/spark.png',
          frameSource: 'RP/particles/spark.json'
        },
        draw
      )
    ).toEqual(new Uint8Array([7]))
    expect(
      await renderFeatureVisual(
        { type: 'sprite', texturePath: 'RP/textures/particle/spark.png' },
        draw
      )
    ).toEqual(new Uint8Array([1]))
  })

  it('draws blocks and structures through their renderers', async () => {
    const renderBlock = vi.fn(async () => new Uint8Array([5]))
    expect(
      await renderFeatureVisual(
        { type: 'block', identifier: 'demo:ore', path: 'BP/blocks/ore.json' },
        { ...renderer({}), renderBlock }
      )
    ).toEqual(new Uint8Array([5]))
    expect(renderBlock).toHaveBeenCalledWith(expect.objectContaining({ identifier: 'demo:ore' }))
    const renderStructure = vi.fn(async (bytes: Uint8Array) => image(bytes[0]! + 1))
    expect(
      await renderFeatureVisual(
        { type: 'structure', path: 'BP/structures/tower.mcstructure' },
        { ...renderer({ 'BP/structures/tower.mcstructure': 8 }), renderStructure }
      )
    ).toEqual(new Uint8Array([9]))
    expect(await renderFeatureVisual({ type: 'none' }, renderer({}))).toBeNull()
  })
})

describe('feature textures', () => {
  it("evaluates a particle's billboard UVs at the start of its life", () => {
    const region = particleTextureRegion({
      particle_effect: {
        components: {
          'minecraft:particle_appearance_billboard': {
            uv: {
              texture_width: 128,
              texture_height: 128,
              flipbook: { base_UV: [8, 16], size_UV: [8, 8] }
            }
          }
        }
      }
    })
    const pixels = new Uint8ClampedArray(256 * 256 * 4)
    pixels[(32 * 256 + 16) * 4] = 99
    const cropped = cropTextureRegion(
      { width: 256, height: 256, data: pixels } as ImageData,
      region
    )
    expect([cropped.width, cropped.height, cropped.data[0]]).toEqual([16, 16, 99])
    // Canvas `putImageData` (thumbnail PNG encoding) rejects ImageData-shaped objects.
    class FakeImageData {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number
      ) {}
    }
    vi.stubGlobal('ImageData', FakeImageData)
    try {
      expect(
        cropTextureRegion(cropped, {
          x: 0,
          y: 0,
          width: 8,
          height: 8,
          textureWidth: null,
          textureHeight: null
        })
      ).toBeInstanceOf(FakeImageData)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(
      particleTextureRegion({
        particle_effect: {
          components: {
            'minecraft:particle_initialization': { per_render_expression: 'v.frame = 2;' },
            'minecraft:particle_appearance_billboard': {
              uv: { texture_width: 64, texture_height: 64, uv: ['v.frame * 8', 0], uv_size: [8, 8] }
            }
          }
        }
      })
    ).toMatchObject({ x: 16, y: 0, width: 8, height: 8 })
    // Legacy `texturewidth` declares the size; without one, the image's own.
    expect(
      particleTextureRegion({
        particle_effect: {
          components: {
            'minecraft:particle_appearance_billboard': {
              uv: { texturewidth: 32, textureheight: 16, uv: [8, 0], uv_size: [8, 8] }
            }
          }
        }
      })
    ).toEqual({ x: 8, y: 0, width: 8, height: 8, textureWidth: 32, textureHeight: 16 })
    const own = particleTextureRegion({
      particle_effect: {
        components: {
          'minecraft:particle_appearance_billboard': { uv: { uv: [4, 0], uv_size: [4, 4] } }
        }
      }
    })
    expect(own).toMatchObject({ textureWidth: null, textureHeight: null })
    const strip = cropTextureRegion(
      { width: 16, height: 4, data: new Uint8ClampedArray(16 * 4 * 4) } as ImageData,
      own
    )
    expect([strip.width, strip.height]).toEqual([4, 4])
    // A size that does not resolve shows the whole texture.
    expect(
      particleTextureRegion({
        particle_effect: {
          components: {
            'minecraft:particle_appearance_billboard': {
              uv: { uv: [0, 0], uv_size: ['v.missing', 8] }
            }
          }
        }
      })
    ).toBeNull()
  })
})
