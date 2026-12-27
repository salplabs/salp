import { describe, expect, it } from 'vite-plus/test'
import { DataTexture, DoubleSide, FrontSide, RGBAFormat, UnsignedByteType } from 'three'
import {
  advanceEntityMaterialTime,
  createEntityTextureMaterial,
  setEntityTextureLighting,
  setEntityTextureTraits,
  setEntityTextureTint,
  setEntityTextureMap
} from './entityTextureMaterial'
import { elementHasTranslucency, readTexturePixels, repaintTexturePixels } from './cubeTranslucency'
import { ELEMENT_CUBE } from './core/types'

function rgbaTexture(pixels: number[], width = 2, height = 2) {
  const data = new Uint8Array(pixels)
  const texture = new DataTexture(data, width, height, RGBAFormat, UnsignedByteType)
  texture.needsUpdate = true
  return texture
}

describe('createEntityTextureMaterial', () => {
  it('creates cutout materials with depth write and forced opaque alpha', () => {
    const texture = rgbaTexture([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    const material = createEntityTextureMaterial(texture, 'cutout')

    expect(material.transparent).toBe(false)
    expect(material.depthWrite).toBe(true)
    expect(material.side).toBe(DoubleSide)
    expect(material.uniforms.ALPHABLEND.value).toBe(false)
    expect(material.fragmentShader).toContain('if (!ALPHABLEND)')
    expect(material.fragmentShader).toContain('if (color.a < 0.01) discard')

    material.dispose()
    texture.dispose()
  })

  it('draws material traits: one-sided culling, colour masks and a shared glint clock', () => {
    const texture = rgbaTexture([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    const leather = createEntityTextureMaterial(texture, 'cutout', { colorMask: true, glint: true })
    const plain = createEntityTextureMaterial(texture, 'cutout', { doubleSided: false })
    expect(leather.uniforms.COLORMASK.value).toBe(true)
    expect(leather.uniforms.GLINT.value).toBe(true)
    expect(plain.side).toBe(FrontSide)
    const before = plain.uniforms.TIME.value as number
    advanceEntityMaterialTime(0.5)
    expect(leather.uniforms.TIME.value).toBeCloseTo(before + 0.5)
    setEntityTextureTraits(plain, { emissive: true })
    expect(plain.side).toBe(DoubleSide)
    expect(plain.uniforms.EMISSIVE.value).toBe(true)
    setEntityTextureTraits(leather)
    expect(leather.uniforms.COLORMASK.value).toBe(false)
    expect(leather.uniforms.GLINT.value).toBe(false)
    leather.dispose()
    plain.dispose()
    texture.dispose()
  })

  it('lights as a render controller asks, and never shades an unshaded block face', () => {
    const texture = rgbaTexture([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    const entity = createEntityTextureMaterial(texture, 'cutout')
    setEntityTextureLighting(entity, { ignore: false, multiplier: 0.5 })
    expect(entity.uniforms.SHADE.value).toBe(true)
    expect(entity.uniforms.LIGHTCOLOR.value).toMatchObject({ r: 0.5, g: 0.5, b: 0.5 })
    setEntityTextureLighting(entity, { ignore: true, multiplier: 0.5 })
    expect(entity.uniforms.SHADE.value).toBe(false)
    expect(entity.uniforms.LIGHTCOLOR.value).toMatchObject({ r: 1, g: 1, b: 1 })
    setEntityTextureLighting(entity, null)
    expect(entity.uniforms.SHADE.value).toBe(true)

    const block = createEntityTextureMaterial(texture, 'cutout', { unshaded: true })
    setEntityTextureLighting(block, null)
    expect(block.uniforms.SHADE.value).toBe(false)
    entity.dispose()
    block.dispose()
    texture.dispose()
  })

  it('creates blend materials without depth write', () => {
    const texture = rgbaTexture([0, 0, 255, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    const material = createEntityTextureMaterial(texture, 'blend')

    expect(material.transparent).toBe(true)
    expect(material.depthWrite).toBe(false)
    expect(material.side).toBe(DoubleSide)
    expect(material.uniforms.ALPHABLEND.value).toBe(true)
    expect(material.uniforms.map.value).toBe(texture)
    expect(material.map).toBe(texture)

    const next = rgbaTexture([0, 255, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    setEntityTextureMap(material, next)
    expect(material.map).toBe(next)
    expect(material.uniforms.map.value).toBe(next)
    setEntityTextureTint(material, [0.25, 0.5, 0.75])
    expect(material.uniforms.TINTCOLOR.value).toMatchObject({ r: 0.25, g: 0.5, b: 0.75 })
    expect(material.uniforms.TINTNORMAL.value).toBe(true)
    expect(material.uniforms.TINTCOLORABLE.value).toBe(true)

    setEntityTextureTint(material, [0.75, 0.5, 0.25], { normal: false, colorable: true })
    expect(material.uniforms.TINTNORMAL.value).toBe(false)
    expect(material.uniforms.TINTCOLORABLE.value).toBe(true)
    setEntityTextureTint(material, null)
    expect(material.uniforms.TINTNORMAL.value).toBe(false)
    expect(material.uniforms.TINTCOLORABLE.value).toBe(false)

    material.dispose()
    texture.dispose()
    next.dispose()
  })
})

/** Whether one cube face covering the rectangle (texture pixels, V down) counts as translucent. */
function faceHasTranslucency(
  texture: DataTexture,
  left: number,
  top: number,
  right: number,
  bottom: number
) {
  const pixels = readTexturePixels(texture)
  if (!pixels) return false
  const geometry = {
    elements: {
      count: 1,
      kind: new Uint8Array([ELEMENT_CUBE]),
      firstFace: new Uint32Array([0]),
      faceCount: new Uint32Array([1])
    },
    faces: { count: 1, vertexStart: new Uint32Array([0]) },
    uvs: new Float32Array([left, bottom, right, bottom, left, top, right, top]),
    textureSize: [texture.image.width, texture.image.height]
  } as unknown as Parameters<typeof elementHasTranslucency>[1]
  return elementHasTranslucency(pixels, geometry, 0)
}

describe('elementHasTranslucency', () => {
  it('detects mid-alpha under a face UV quad', () => {
    // 2x2: top-left translucent blue, others opaque/empty
    const texture = rgbaTexture([0, 0, 255, 128, 255, 0, 0, 255, 0, 0, 0, 0, 0, 255, 0, 255])
    expect(faceHasTranslucency(texture, 0, 0, 1, 1)).toBe(true)
    expect(faceHasTranslucency(texture, 1, 0, 2, 2)).toBe(false)
    texture.dispose()
  })

  it('ignores fully opaque and fully transparent texels', () => {
    const texture = rgbaTexture([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 0, 0, 0, 255, 255])
    expect(faceHasTranslucency(texture, 0, 0, 2, 2)).toBe(false)
    texture.dispose()
  })

  it('preserves UV rectangle queries when the first mid-alpha texel follows empty rows', () => {
    const texture = rgbaTexture(
      [
        0, 0, 0, 251, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 250, 0, 0, 0,
        255, 0, 0, 0, 255, 0, 0, 0, 1, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0,
        0, 255, 0, 0, 0, 255, 0, 0, 0, 255
      ],
      4,
      4
    )
    expect(faceHasTranslucency(texture, 0, 0, 4, 1)).toBe(false)
    expect(faceHasTranslucency(texture, 1, 1, 2, 2)).toBe(true)
    expect(faceHasTranslucency(texture, 0, 2, 1, 3)).toBe(true)
    expect(faceHasTranslucency(texture, 2, 0, 4, 4)).toBe(false)
    texture.dispose()
  })

  it('repaints a dirty rectangle to the index a fresh read builds', () => {
    let seed = 7
    const random = (limit: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 8) % limit
    const alphas = [0, 1, 128, 250, 251, 255]
    const texture = rgbaTexture(new Array(9 * 7 * 4).fill(255), 9, 7)
    const image = texture.image as { width: number; height: number; data: Uint8Array }
    let pixels = readTexturePixels(texture)
    expect(pixels).toBeNull()
    for (let dab = 0; dab < 300; dab++) {
      const left = random(9)
      const top = random(7)
      const dirty = { left, top, right: left + 1 + random(4), bottom: top + 1 + random(4) }
      const before = pixels?.translucency.slice()
      for (let y = top; y < Math.min(7, dirty.bottom); y++)
        for (let x = left; x < Math.min(9, dirty.right); x++)
          if (random(2)) image.data[(y * 9 + x) * 4 + 3] = alphas[random(alphas.length)]!
      const result = repaintTexturePixels(pixels, image, dirty)
      pixels = result.pixels
      const fresh = readTexturePixels(texture)
      expect(pixels?.translucency ?? null).toEqual(
        fresh?.translucency ?? (pixels ? new Uint32Array(10 * 7) : null)
      )
      expect(result.changed).toBe(String(before ?? '') !== String(pixels?.translucency ?? ''))
    }
    texture.dispose()
  })
})
