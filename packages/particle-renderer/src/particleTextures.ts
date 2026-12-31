import { loadImage, waitForTextureImage } from '@salplabs/pyrosome/image'
import type { SpriteImage } from '@salplabs/pyrosome/billboards'
import type { ParticleTextureStatus, TextureSource } from './types'

export type TextureLoadResult = { texture: SpriteImage; status: ParticleTextureStatus }

// Pyrosome owns nearest sampling and the GPU lifetime. Borrow immutable
// decoded pixels by identity so all missing sprites share a single upload.
const checker = {
  width: 2,
  height: 2,
  data: new Uint8Array([255, 0, 255, 255, 24, 24, 24, 255, 24, 24, 24, 255, 255, 0, 255, 255])
}

export async function loadTexture(
  source: TextureSource | null | undefined,
  reference?: string,
  sourcePath?: string
): Promise<TextureLoadResult> {
  const resolvedPath =
    source && typeof source !== 'string' && !(source instanceof Uint8Array) && !('image' in source)
      ? source.resolvedPath
      : undefined
  const fallback = () => ({
    texture: checker,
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

  if (!source) return fallback()
  let texture: SpriteImage
  try {
    if (typeof source !== 'string' && 'image' in source) {
      texture = source.image as SpriteImage
      if (!texture) return fallback()
      await waitForTextureImage(texture)
    } else if (typeof source !== 'string' && 'imageData' in source && source.imageData) {
      texture = source.imageData
    } else {
      if (typeof Image === 'undefined') return fallback()
      const asset =
        typeof source === 'string'
          ? { url: source }
          : source instanceof Uint8Array
            ? { bytes: source }
            : source
      if (asset.ready) await asset.ready
      const bytes = asset.bytes
      // Blob snapshots ordinary views itself. Shared buffers need a copy.
      const objectUrl = bytes
        ? URL.createObjectURL(
            new Blob(
              [
                bytes.buffer instanceof ArrayBuffer
                  ? (bytes as Uint8Array<ArrayBuffer>)
                  : bytes.slice()
              ],
              { type: asset.mime ?? 'image/png' }
            )
          )
        : undefined
      try {
        const url = objectUrl ?? asset.url
        if (!url) return fallback()
        texture = await loadImage(url)
      } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl)
      }
    }
    const { width, height } = texture
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
      return fallback()
    if (
      'data' in texture &&
      (!(texture.data instanceof Uint8Array) || texture.data.length < width * height * 4)
    )
      return fallback()
    return {
      texture,
      status: { state: 'ready', reference, sourcePath, resolvedPath, width, height }
    }
  } catch {
    return fallback()
  }
}
