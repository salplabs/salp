/**
 * Texture helpers for drawing a `FeatureVisual`: the region a sprite's frame
 * source (a particle's billboard) samples, and cropping to it.
 */
import { makeImageData } from '@salpland/asset-source/imageData'
import { Molang } from '@salpland/molang'
import { parseParticleDocument, type ParticleExpression } from '@salpland/particle-renderer/core'

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Pixel region in a declared texture size; null sizes are the image's own. */
type TextureRegion = {
  x: number
  y: number
  width: number
  height: number
  textureWidth: number | null
  textureHeight: number | null
}

/**
 * The region a particle's billboard samples at the start of its life, read
 * by the particle renderer's own parser (`texture_width` or legacy
 * `texturewidth`, else the image's size). UV expressions are evaluated
 * after the emitter's and particle's initialization, with random values at
 * their midpoint and age 0, so a flipbook shows its first frame. Null shows
 * the whole texture, as do expressions that do not resolve to a positive size.
 */
export function particleTextureRegion(effect: unknown): TextureRegion | null {
  if (!isObject(effect) || !isObject(effect.particle_effect)) return null
  const config = parseParticleDocument(effect)
  if (config.textureMode === 'full') return null
  const random = Object.fromEntries(
    ['particle', 'emitter'].flatMap(owner =>
      [1, 2, 3, 4].map(index => [`${owner}_random_${index}`, 0.5])
    )
  )
  const molang = new Molang({
    variable: {
      ...random,
      emitter_age: 0,
      emitter_lifetime: 1,
      particle_age: 0,
      particle_lifetime: 1
    }
  })
  for (const expression of [
    ...config.emitterCreationExpressions,
    ...config.emitterUpdateExpressions,
    ...config.particleCreationExpressions,
    ...config.particleUpdateExpressions,
    ...config.particleRenderExpressions
  ])
    molang.execute(expression)
  const number = (value: ParticleExpression): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (!value.trim()) return null
    const result = molang.execute(value)
    return typeof result === 'number' && Number.isFinite(result) ? result : null
  }
  const pair = ([first, second]: readonly [ParticleExpression, ParticleExpression]) => {
    const [x, y] = [number(first), number(second)]
    return x === null || y === null ? null : ([x, y] as const)
  }
  const animated = config.textureMode === 'animated'
  const origin = pair(animated ? config.flipbookBaseUv : config.textureUv)
  const extent = pair(animated ? config.flipbookSizeUv : config.textureUvSize)
  const size = (axis: 0 | 1) =>
    config.textureSizeFromImage[axis] ? null : (number(config.textureSize[axis]) ?? 1)
  const [textureWidth, textureHeight] = [size(0), size(1)]
  if (!origin || !extent || extent[0] <= 0 || extent[1] <= 0) return null
  if ((textureWidth ?? 1) <= 0 || (textureHeight ?? 1) <= 0) return null
  return {
    x: origin[0],
    y: origin[1],
    width: extent[0],
    height: extent[1],
    textureWidth,
    textureHeight
  }
}

/** A region of a texture, scaled to the image's actual size. */
export function cropTextureRegion(image: ImageData, region: TextureRegion | null): ImageData {
  if (!region) return image
  const scaleX = image.width / (region.textureWidth ?? image.width)
  const scaleY = image.height / (region.textureHeight ?? image.height)
  const left = Math.max(0, Math.floor(region.x * scaleX))
  const top = Math.max(0, Math.floor(region.y * scaleY))
  const width = Math.min(image.width - left, Math.max(1, Math.round(region.width * scaleX)))
  const height = Math.min(image.height - top, Math.max(1, Math.round(region.height * scaleY)))
  // Also NaN, from a degenerate declared texture size.
  if (!(width > 0 && height > 0)) return image
  const data = new Uint8ClampedArray(width * height * 4)
  for (let row = 0; row < height; row++) {
    const start = ((top + row) * image.width + left) * 4
    data.set(image.data.subarray(start, start + width * 4), row * width * 4)
  }
  return makeImageData(width, height, data)
}
