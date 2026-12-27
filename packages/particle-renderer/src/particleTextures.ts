import {
  ClampToEdgeWrapping,
  DataTexture,
  NearestFilter,
  NoColorSpace,
  RGBAFormat,
  Texture,
  TextureLoader,
  UnsignedByteType
} from 'three'
import type { ParticleTextureStatus, TextureSource } from './types'
import { number } from './particleEvaluation'

export type TextureLoadResult = {
  texture: Texture
  status: ParticleTextureStatus
}

function fallbackTexture(): Texture {
  // A checkerboard is intentionally obvious in the editor so confirmed
  // missing texture data cannot be mistaken for a valid texture.
  const texture = new DataTexture(
    new Uint8Array([255, 0, 255, 255, 24, 24, 24, 255, 24, 24, 24, 255, 255, 0, 255, 255]),
    2,
    2,
    RGBAFormat,
    UnsignedByteType
  )
  texture.flipY = false
  texture.colorSpace = NoColorSpace
  texture.wrapS = ClampToEdgeWrapping
  texture.wrapT = ClampToEdgeWrapping
  texture.magFilter = NearestFilter
  texture.minFilter = NearestFilter
  texture.generateMipmaps = false
  texture.needsUpdate = true
  return texture
}

/**
 * Nearest-filtered pixel art settings for particle billboards (`flipY = false`).
 *
 * The particle shader tints and blends stored color values like Bedrock and
 * writes the result unconverted, so textures must not be decoded to linear.
 */
export function configureNearestPixelTexture(texture: Texture): Texture {
  texture.flipY = false
  texture.colorSpace = NoColorSpace
  texture.wrapS = ClampToEdgeWrapping
  texture.wrapT = ClampToEdgeWrapping
  texture.generateMipmaps = false
  texture.magFilter = NearestFilter
  texture.minFilter = NearestFilter
  texture.needsUpdate = true
  return texture
}

function textureDimensions(texture: Texture): { width: number; height: number } | null {
  const image = texture.image as
    | { width?: unknown; height?: unknown; naturalWidth?: unknown; naturalHeight?: unknown }
    | undefined
  const width = number(image?.width) || number(image?.naturalWidth)
  const height = number(image?.height) || number(image?.naturalHeight)
  return width > 0 && height > 0 ? { width, height } : null
}

type TextureImageEventTarget = {
  complete?: boolean
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

function waitForTextureImage(image: unknown): Promise<void> {
  if (
    !image ||
    typeof image !== 'object' ||
    (image as TextureImageEventTarget).complete !== false
  ) {
    return Promise.resolve()
  }
  const target = image as TextureImageEventTarget
  if (!target.addEventListener || !target.removeEventListener) {
    return Promise.reject(
      new Error('Texture image is incomplete and cannot report decode completion.')
    )
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener?.('load', onLoad)
      target.removeEventListener?.('error', onError)
    }
    const onLoad = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error('Texture image could not be decoded.'))
    }
    target.addEventListener?.('load', onLoad)
    target.addEventListener?.('error', onError)
  })
}

export async function loadTexture(
  source: TextureSource | null | undefined,
  reference?: string,
  sourcePath?: string
): Promise<TextureLoadResult> {
  const resolvedPath =
    source &&
    typeof source !== 'string' &&
    !(source instanceof Uint8Array) &&
    !(source instanceof Texture)
      ? source.resolvedPath
      : undefined
  const fallback = () => ({
    texture: fallbackTexture(),
    status: {
      state: 'fallback',
      reference,
      sourcePath,
      resolvedPath,
      missing: source == null,
      reason: resolvedPath
        ? `Texture ${resolvedPath} could not be decoded.`
        : source == null
          ? 'Particle texture file could not be resolved.'
          : 'Particle texture bytes could not be decoded.'
    } satisfies ParticleTextureStatus
  })

  if (source instanceof Texture) {
    try {
      await waitForTextureImage(source.image)
    } catch {
      return fallback()
    }
    const clone = configureNearestPixelTexture(source.clone())
    const dimensions = textureDimensions(clone)
    if (!dimensions) return fallback()
    return {
      texture: clone,
      status: { state: 'ready', reference, sourcePath, resolvedPath, ...dimensions }
    }
  }
  if (source instanceof Uint8Array)
    return loadTexture({ bytes: source, resolvedPath }, reference, sourcePath)
  if (source && typeof source !== 'string' && source.imageData) {
    const { data, width, height } = source.imageData
    if (width <= 0 || height <= 0 || data.length < width * height * 4) return fallback()
    const texture = configureNearestPixelTexture(
      new DataTexture(new Uint8Array(data), width, height, RGBAFormat, UnsignedByteType)
    )
    return {
      texture,
      status: { state: 'ready', reference, sourcePath, resolvedPath, width, height }
    }
  }
  if (source && typeof source !== 'string' && source.bytes) {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined') return fallback()
    const bytes = new Uint8Array(source.bytes)
    const url = URL.createObjectURL(
      new Blob([bytes.buffer as ArrayBuffer], { type: source.mime ?? 'image/png' })
    )
    try {
      return await loadTexture({ url, resolvedPath }, reference, sourcePath)
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  const url = typeof source === 'string' ? source : source?.url
  if (!url || typeof Image === 'undefined') {
    return fallback()
  }
  try {
    if (source && typeof source !== 'string' && source.ready) await source.ready
    const texture = configureNearestPixelTexture(
      await new Promise<Texture>((resolve, reject) => {
        new TextureLoader().load(url, resolve, undefined, reject)
      })
    )
    const dimensions = textureDimensions(texture)
    if (!dimensions) return fallback()
    return {
      texture,
      status: { state: 'ready', reference, sourcePath, resolvedPath, ...dimensions }
    }
  } catch {
    return fallback()
  }
}
