/** Detect preview tab kinds for binary media assets. */

type MediaKind = 'image' | 'audio'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'tga'])
const AUDIO_EXTENSIONS = new Set(['ogg', 'mp3', 'wav', 'm4a', 'flac', 'fsb'])

/** Aim for roughly this many CSS pixels on the longer edge for small textures. */
export const TEXTURE_PREVIEW_TARGET_PX = 384

export function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? path
  const dot = base.lastIndexOf('.')
  if (dot < 0) {
    return ''
  }
  return base.slice(dot + 1).toLowerCase()
}

export function mediaKindForPath(path: string): MediaKind | null {
  const ext = extensionOf(path)
  if (IMAGE_EXTENSIONS.has(ext)) {
    return 'image'
  }
  if (AUDIO_EXTENSIONS.has(ext)) {
    return 'audio'
  }
  return null
}

export function mimeForPath(path: string): string {
  switch (extensionOf(path)) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    case 'gif':
      return 'image/gif'
    case 'svg':
      return 'image/svg+xml'
    case 'bmp':
      return 'image/bmp'
    case 'tga':
      return 'image/x-tga'
    case 'ogg':
      return 'audio/ogg'
    case 'mp3':
      return 'audio/mpeg'
    case 'wav':
      return 'audio/wav'
    case 'm4a':
      return 'audio/mp4'
    case 'flac':
      return 'audio/flac'
    case 'fsb':
      return 'application/octet-stream'
    default:
      return 'application/octet-stream'
  }
}

/**
 * Integer nearest-neighbor scale for Minecraft-style pixel art.
 * Small textures (16/32/64/…) are blown up toward ~{@link TEXTURE_PREVIEW_TARGET_PX};
 * already-large images stay at 1×.
 */
export function texturePreviewScale(
  width: number,
  height: number,
  targetPx = TEXTURE_PREVIEW_TARGET_PX
): number {
  const longest = Math.max(width, height)
  if (!Number.isFinite(longest) || longest <= 0) {
    return 1
  }
  return Math.max(1, Math.round(targetPx / longest))
}
