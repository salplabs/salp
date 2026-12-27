type TextureClipboard = {
  width: number
  height: number
  pixels: Uint8ClampedArray
}

let clipboard: TextureClipboard | null = null

export function getTextureClipboard(): TextureClipboard | null {
  if (!clipboard) return null
  return {
    width: clipboard.width,
    height: clipboard.height,
    pixels: new Uint8ClampedArray(clipboard.pixels)
  }
}

export function setTextureClipboard(clip: TextureClipboard): void {
  clipboard = {
    width: clip.width,
    height: clip.height,
    pixels: new Uint8ClampedArray(clip.pixels)
  }
}

export function hasTextureClipboard(): boolean {
  return clipboard !== null && clipboard.width > 0 && clipboard.height > 0
}
