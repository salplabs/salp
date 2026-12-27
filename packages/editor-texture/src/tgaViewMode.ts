/**
 * Bedrock colorable TGA textures (dyeable armor, tinted entities) keep two
 * layers in one image: opaque pixels are the normal layer, and pixels with
 * partial alpha are the colorable mask, where alpha says how strongly the
 * color applies.
 *
 * - `all` shows every pixel opaque, even ones the mask hides.
 * - `normal` shows only the opaque pixels.
 * - `colorable` shows only the mask pixels, opaque.
 */
export type TgaViewMode = 'all' | 'normal' | 'colorable'

export const TGA_VIEW_MODES: readonly { value: TgaViewMode; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'normal', label: 'Normal' },
  { value: 'colorable', label: 'Colorable' }
]

export function isTgaViewMode(value: unknown): value is TgaViewMode {
  return value === 'all' || value === 'normal' || value === 'colorable'
}

/**
 * Show one TGA layer on packed RGBA pixels (alpha in the high byte), in place.
 * Display only: the source alpha stays in the document.
 */
export function applyTgaViewMode(pixels: Uint32Array, mode: TgaViewMode): void {
  for (let index = 0; index < pixels.length; index++) {
    const pixel = pixels[index]!
    const alpha = pixel >>> 24
    const shown = mode === 'all' || (mode === 'normal' ? alpha === 255 : alpha < 255)
    pixels[index] = shown ? (pixel | 0xff000000) >>> 0 : pixel & 0x00ffffff
  }
}

/**
 * Alpha a paint color may have in each view, so strokes land on the layer
 * being looked at: opaque on the normal layer, partial on the colorable mask.
 */
export function tgaPaintAlphaRange(mode: TgaViewMode): { min: number; max: number } {
  if (mode === 'normal') return { min: 255, max: 255 }
  if (mode === 'colorable') return { min: 1, max: 254 }
  return { min: 0, max: 255 }
}

/** `color` (packed RGBA) with its alpha moved into the view's paint range. */
export function fitTgaPaintColor(color: number, mode: TgaViewMode): number {
  const { min, max } = tgaPaintAlphaRange(mode)
  const alpha = Math.max(min, Math.min(max, color >>> 24))
  return ((color & 0x00ffffff) | (alpha << 24)) >>> 0
}
