import type { PixelRect } from '@salplabs/pyrosome/entity'
import type { ModelTexture as Texture } from './scene/imageCache'
import { ELEMENT_CUBE, type CompiledBedrockGeometry } from './core/types'

/** Mid-alpha band treated as translucent for blend-material assignment. */
const TRANSLUCENT_ALPHA_MIN = 1
const TRANSLUCENT_ALPHA_MAX = 250

type ImageLike = {
  width: number
  height: number
} & (
  | HTMLImageElement
  | HTMLCanvasElement
  | ImageBitmap
  | OffscreenCanvas
  | { data: Uint8ClampedArray | Uint8Array }
)

export type TexturePixels = {
  width: number
  height: number
  /**
   * Mid-alpha pixels before each column, row by row (`width + 1` counts a
   * row): a UV query reads two counts per row, and a dab rewrites its own
   * rows alone.
   */
  translucency: Uint32Array
} | null

/** Pixels from (`left`, `top`) up to, not including, (`right`, `bottom`). */
export type { PixelRect } from '@salplabs/pyrosome/entity'

function isMidAlpha(alpha: number): boolean {
  return alpha >= TRANSLUCENT_ALPHA_MIN && alpha <= TRANSLUCENT_ALPHA_MAX
}

function withTranslucencyIndex(
  width: number,
  height: number,
  data: Uint8ClampedArray | Uint8Array
): TexturePixels {
  const end = width * height * 4
  let alphaOffset = 3
  while (alphaOffset < end && !isMidAlpha(data[alphaOffset]!)) {
    alphaOffset += 4
  }
  if (alphaOffset >= end) return null

  // The rows before the first mid-alpha pixel hold only zeros.
  const firstY = Math.floor((alphaOffset - 3) / 4 / width)
  const stride = width + 1
  const translucency = new Uint32Array(stride * height)
  alphaOffset = firstY * width * 4 + 3
  for (let y = firstY; y < height; y++) {
    let count = 0
    let at = y * stride + 1
    for (let x = 0; x < width; x++, at++, alphaOffset += 4) {
      if (isMidAlpha(data[alphaOffset]!)) count++
      translucency[at] = count
    }
  }
  return { width, height, translucency }
}

/**
 * Bring a texture's index up to date after its pixels changed in place within
 * `dirty` (a brush dab). A dab that keeps every pixel's side of the mid-alpha
 * band reads only its own pixels and changes nothing.
 */
export function repaintTexturePixels(
  pixels: TexturePixels,
  image: { width: number; height: number; data: Uint8ClampedArray | Uint8Array },
  dirty: PixelRect
): { pixels: TexturePixels; changed: boolean } {
  const { width, height, data } = image
  const left = Math.max(0, dirty.left)
  const top = Math.max(0, dirty.top)
  const right = Math.min(width, dirty.right)
  const bottom = Math.min(height, dirty.bottom)
  if (!pixels) {
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++)
        if (isMidAlpha(data[(y * width + x) * 4 + 3]!))
          return { pixels: withTranslucencyIndex(width, height, data), changed: true }
    return { pixels, changed: false }
  }
  const { translucency } = pixels
  const stride = width + 1
  let changed = false
  for (let y = top; y < bottom; y++) {
    const row = y * stride
    let count = translucency[row + left]!
    let previous = count
    for (let x = left; x < right; x++) {
      if (isMidAlpha(data[(y * width + x) * 4 + 3]!)) count++
      previous = translucency[row + x + 1]!
      if (previous === count) continue
      translucency[row + x + 1] = count
      changed = true
    }
    const shift = count - previous
    if (shift) for (let x = right + 1; x < stride; x++) translucency[row + x]! += shift
  }
  return { pixels, changed }
}

/**
 * The texture's mid-alpha index, or null when it has no mid-alpha pixels (or
 * cannot be read). Reading an HTML image goes through a canvas: call it once
 * per texture and keep the result.
 */
export function readTexturePixels(texture: Texture): TexturePixels {
  const image = texture.image as ImageLike | undefined
  if (!image?.width || !image?.height) return null

  if ('data' in image && image.data)
    return withTranslucencyIndex(image.width, image.height, image.data)

  try {
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(image.width, image.height)
        : document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    // Without it the pixels go to the graphics card and back, which stalls the page for 30 to 140 ms.
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null
    if (!ctx) return null
    ctx.drawImage(image as CanvasImageSource, 0, 0)
    const { data } = ctx.getImageData(0, 0, image.width, image.height)
    return withTranslucencyIndex(image.width, image.height, data)
  } catch {
    return null
  }
}

function rectHasTranslucency(
  pixels: NonNullable<TexturePixels>,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): boolean {
  const left = Math.min(pixels.width - 1, Math.max(0, Math.floor(Math.min(x0, x1))))
  const right = Math.max(1, Math.min(pixels.width, Math.ceil(Math.max(x0, x1))))
  const top = Math.min(pixels.height - 1, Math.max(0, Math.floor(Math.min(y0, y1))))
  const bottom = Math.max(1, Math.min(pixels.height, Math.ceil(Math.max(y0, y1))))
  if (right <= left || bottom <= top) return false

  const stride = pixels.width + 1
  const { translucency } = pixels
  for (let row = top * stride; row < bottom * stride; row += stride)
    if (translucency[row + right] !== translucency[row + left]) return true
  return false
}

/**
 * True when any face of the element covers mid-alpha texels. A translucent
 * detail in an atlas must not disable depth writes on unrelated opaque cubes,
 * so each cube is checked on its own, with all its faces in one mode.
 */
export function elementHasTranslucency(
  pixels: NonNullable<TexturePixels>,
  compiled: Pick<CompiledBedrockGeometry, 'elements' | 'faces' | 'uvs' | 'textureSize'>,
  element: number
): boolean {
  const { elements, faces, uvs, textureSize } = compiled
  // Meshes that are not cubes count as covering the whole texture.
  if (elements.kind[element] !== ELEMENT_CUBE)
    return rectHasTranslucency(pixels, 0, 0, pixels.width, pixels.height)

  const scaleU = pixels.width / textureSize[0]
  const scaleV = pixels.height / textureSize[1]
  const first = elements.firstFace[element]!
  for (let face = first; face < first + elements.faceCount[element]!; face++) {
    const at = faces.vertexStart[face]! * 2
    // UVs outside the texture clamp to its edge in `rectHasTranslucency`.
    const left = Math.min(uvs[at]!, uvs[at + 2]!, uvs[at + 4]!, uvs[at + 6]!)
    const right = Math.max(uvs[at]!, uvs[at + 2]!, uvs[at + 4]!, uvs[at + 6]!)
    const top = Math.min(uvs[at + 1]!, uvs[at + 3]!, uvs[at + 5]!, uvs[at + 7]!)
    const bottom = Math.max(uvs[at + 1]!, uvs[at + 3]!, uvs[at + 5]!, uvs[at + 7]!)
    if (rectHasTranslucency(pixels, left * scaleU, top * scaleV, right * scaleU, bottom * scaleV))
      return true
  }
  return false
}
