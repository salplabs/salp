/**
 * Painting on the model: a brush stroke stamps square dabs into the base
 * texture at the texels under the pointer, shows each dab at once and saves
 * the texture when the stroke ends. Texel coordinates are the geometry's
 * logical texels; a high-resolution texture is painted at its own scale.
 */

export type Rgba = readonly [number, number, number, number]

/** The texture a stroke paints: its file, pixels and pixels per logical texel. */
export type PaintTarget = { path: string; image: ImageData; scale: number }

/** Pixels from (`left`, `top`) up to, not including, (`right`, `bottom`). */
export type PixelRect = { left: number; top: number; right: number; bottom: number }

/**
 * Set a `size`×`size` logical-texel square centered on `texel`
 * to `color`, clipped to the image. Returns the square's pixels, or
 * null when none changed.
 */
export function stampSquare(
  target: PaintTarget,
  texel: readonly [number, number],
  size: number,
  color: Rgba
): PixelRect | null {
  const { image, scale } = target
  const offset = Math.floor((size - 1) / 2)
  const x0 = Math.floor((texel[0] - offset) * scale)
  const y0 = Math.floor((texel[1] - offset) * scale)
  const left = Math.max(0, x0)
  const top = Math.max(0, y0)
  const right = Math.min(image.width, x0 + Math.ceil(size * scale))
  const bottom = Math.min(image.height, y0 + Math.ceil(size * scale))
  let changed = false
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++) {
      const at = (y * image.width + x) * 4
      for (let channel = 0; channel < 4; channel++) {
        if (image.data[at + channel] === color[channel]) continue
        image.data[at + channel] = color[channel]!
        changed = true
      }
    }
  return changed ? { left, top, right, bottom } : null
}

/** `#rrggbb` (and an optional alpha 0–255) as a brush colour. */
export function brushColor(hex: string, alpha = 255): Rgba {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim())?.[1] ?? '000000'
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
    alpha
  ]
}

type ModelPaintHost<T extends PaintTarget = PaintTarget> = {
  /** The logical texel under a canvas point, or null over nothing (or another texture). */
  texelAt: (clientX: number, clientY: number) => [number, number] | null
  /** Capture the path now, then wait for the previous stroke before reading the pixels. */
  load: (previousSave: Promise<void>) => Promise<T | null>
  /** Show the painted pixels now; only those in `dirty` changed. */
  show: (target: T, dirty: PixelRect) => void
  /** Save the texture after a stroke. */
  save: (target: T) => Promise<void>
}

export function createModelPaint<T extends PaintTarget>(host: ModelPaintHost<T>) {
  let saving = Promise.resolve()
  let loading: Promise<T | null> | null = null
  let stroke: { target: Promise<T | null>; dirty: boolean } | null = null
  return {
    /** Paint a dab at a canvas point; strokes call this on press and every move. */
    async dab(clientX: number, clientY: number, size: number, color: Rgba) {
      const texel = host.texelAt(clientX, clientY)
      if (!texel) return
      if (!stroke) {
        loading ??= host.load(saving)
        stroke = { target: loading, dirty: false }
      }
      const current = stroke
      const target = await current.target
      const changed = target && stampSquare(target, texel, size, color)
      if (!changed) return
      current.dirty = true
      host.show(target, changed)
    },
    /** Dabs and the save await the same load, so they run in pointer order. */
    end() {
      const current = stroke
      if (!current) return saving
      stroke = null
      saving = current.target.then(async target => {
        if (target && current.dirty) await host.save(target)
      })
      return saving
    },
    /** A reload affects the next stroke. The current one keeps its own target. */
    reset() {
      loading = null
    }
  }
}
