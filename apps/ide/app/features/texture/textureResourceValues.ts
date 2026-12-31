import { cloneImageData } from '@salplabs/asset-source/imageData'
import { StudioDelta, StudioSnapshot } from './model/texturePixels'
import type { TexturePadding } from '@salplabs/editor-texture'
import type { TextureResourceState } from './textureEditorResource'

export function receiveTexture(value: TextureResourceState): TextureResourceState {
  if (value instanceof StudioDelta && value.take()) return value
  return value instanceof StudioSnapshot
    ? { imageData: value.imageData, contentRevision: value.contentRevision }
    : cloneTextureResourceState(value)
}

export function cloneTextureResourceState(value: TextureResourceState): TextureResourceState {
  return {
    imageData: cloneImageData(value.imageData),
    contentRevision: value.contentRevision
  }
}

export function sameTextureContent(
  left: TextureResourceState,
  right: TextureResourceState
): boolean {
  // A revision marks a deliberate edit, so a step from an unversioned (loaded)
  // state to a versioned one counts even when the flattened pixels match: the
  // studio's first layer or frame change must still be one undo step.
  if (left.contentRevision !== right.contentRevision) return false
  const leftImage = left.imageData
  const rightImage = right.imageData
  // Panes can reuse a revision number, so it only vouches for a shared buffer.
  if (leftImage === rightImage && left.contentRevision !== undefined) return true
  return sameImageDataContent(leftImage, rightImage)
}

/** Allocation-free pixel equality for occasional unversioned comparisons. */
export function sameImageDataContent(leftImage: ImageData, rightImage: ImageData): boolean {
  if (leftImage.width !== rightImage.width || leftImage.height !== rightImage.height) return false
  return samePixelBytes(leftImage.data, rightImage.data)
}

/** Byte-for-byte equality of two pixel buffers without allocating. */
export function samePixelBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false
  if (
    (left instanceof Uint8ClampedArray || left instanceof Uint8Array) &&
    (right instanceof Uint8ClampedArray || right instanceof Uint8Array) &&
    (left.byteOffset & 3) === 0 &&
    (right.byteOffset & 3) === 0
  ) {
    const words = left.byteLength >>> 2
    const left32 = new Uint32Array(left.buffer, left.byteOffset, words)
    const right32 = new Uint32Array(right.buffer, right.byteOffset, words)
    for (let index = 0; index < words; index++) {
      if (left32[index] !== right32[index]) return false
    }
    for (let index = words << 2; index < left.length; index++) {
      if (left[index] !== right[index]) return false
    }
    return true
  }
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export function textureSetMapPadding(name: string): TexturePadding {
  if (name === 'normal') return [128, 128, 255, 255]
  if (name === 'heightmap') return [127, 127, 127, 255]
  if (name === 'metalness_emissive_roughness') return [0, 0, 255, 255]
  if (name === 'metalness_emissive_roughness_subsurface') return [0, 0, 255, 0]
  if (name === 'roughness') return [255, 255, 255, 255]
  if (name === 'metalness' || name === 'emissive') return [0, 0, 0, 255]
  return [0, 0, 0, 0]
}
