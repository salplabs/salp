import type { PixelRect } from './pixelRegion'
import { makeImageData } from '@salplabs/asset-source/imageData'

export type TextureAdjustments = {
  hue: number
  saturation: number
  brightness: number
  contrast: number
}

export type TextureAdjustmentKind = keyof TextureAdjustments

/** An edge or the centre, or a point where 0 is left/top and 1 is right/bottom. */
export type ResizeCanvasAnchor =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'center'
  | { x: 0 | 0.5 | 1; y: 0 | 0.5 | 1 }

const NAMED_ANCHORS = {
  left: { x: 0, y: 0.5 },
  right: { x: 1, y: 0.5 },
  up: { x: 0.5, y: 0 },
  down: { x: 0.5, y: 1 },
  center: { x: 0.5, y: 0.5 }
} as const

export type TexturePadding = [number, number, number, number]

/** Resize a canvas without changing texel size; pixels outside the source are padded. */
export function resizeCanvasImageData(
  source: ImageData,
  width: number,
  height: number,
  anchor: ResizeCanvasAnchor = 'center',
  fill: TexturePadding = [0, 0, 0, 0]
): ImageData {
  const next = makeImageData(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)))
  for (let index = 0; index < next.data.length; index += 4) {
    next.data[index] = fill[0]
    next.data[index + 1] = fill[1]
    next.data[index + 2] = fill[2]
    next.data[index + 3] = fill[3]
  }

  const targetWidth = next.width
  const targetHeight = next.height
  const point = typeof anchor === 'string' ? NAMED_ANCHORS[anchor] : anchor
  const offset = (target: number, size: number, at: number) =>
    at === 0.5 ? Math.floor((target - size) / 2) : at === 1 ? target - size : 0
  const offsetX = offset(targetWidth, source.width, point.x)
  const offsetY = offset(targetHeight, source.height, point.y)
  const sourceX = Math.max(0, -offsetX)
  const sourceY = Math.max(0, -offsetY)
  const targetX = Math.max(0, offsetX)
  const targetY = Math.max(0, offsetY)
  const copyWidth = Math.min(source.width - sourceX, targetWidth - targetX)
  const copyHeight = Math.min(source.height - sourceY, targetHeight - targetY)
  if (copyWidth <= 0 || copyHeight <= 0) return next
  for (let y = 0; y < copyHeight; y++) {
    const sourceStart = ((sourceY + y) * source.width + sourceX) * 4
    const targetStart = ((targetY + y) * targetWidth + targetX) * 4
    next.data.set(source.data.subarray(sourceStart, sourceStart + copyWidth * 4), targetStart)
  }
  return next
}

function clamp(value: number): number {
  const rounded = Math.round(value)
  return rounded <= 0 ? 0 : rounded >= 255 ? 255 : rounded
}

/** Adjustments with the per-pixel constants worked out, from {@link compileAdjustments}. */
type CompiledAdjustments = {
  /** Contrast per channel byte, applied last; `null` when it changes nothing. */
  contrast: Uint8Array | null
  /** Offsets in HSL; `null` when hue, saturation and brightness stay as they are. */
  hsl: {
    /** In sixths of the color circle, from 0 to 6. */
    hue: number
    saturation: number
    lightness: number
  } | null
}

export function compileAdjustments(adjustments: TextureAdjustments): CompiledAdjustments {
  const { hue, saturation, brightness } = adjustments
  const amount = Math.max(-100, Math.min(100, adjustments.contrast))
  const factor = (259 * (amount + 255)) / (255 * (259 - amount))
  const turns = hue / 360
  return {
    contrast:
      amount === 0
        ? null
        : Uint8Array.from({ length: 256 }, (_, value) => clamp(factor * (value - 128) + 128)),
    hsl:
      hue === 0 && saturation === 0 && brightness === 0
        ? null
        : {
            hue: (turns - Math.floor(turns)) * 6,
            saturation: 1 + saturation / 100,
            lightness: brightness / 100
          }
  }
}

/**
 * Adjust `rect` of an image `width` pixels wide from `src` into `dst`, both
 * `rect.width`-wide buffers of packed pixels. Pixels outside `mask` (a byte per
 * image pixel) and fully transparent ones are copied unchanged, so `dst` is
 * complete after every call and can be reused for the next one.
 */
export function adjustPackedPixels(
  src: Uint32Array,
  dst: Uint32Array,
  width: number,
  rect: PixelRect,
  mask: Uint8Array | null,
  compiled: CompiledAdjustments
): void {
  dst.set(src)
  const { contrast, hsl } = compiled
  if (!contrast && !hsl) return
  for (let y = 0; y < rect.height; y++) {
    const rowStart = y * rect.width
    const maskStart = (rect.y + y) * width + rect.x
    for (let x = 0; x < rect.width; x++) {
      if (mask && !mask[maskStart + x]) continue
      const color = src[rowStart + x]!
      if (color >>> 24 === 0) continue
      let red = color & 0xff
      let green = (color >>> 8) & 0xff
      let blue = (color >>> 16) & 0xff
      if (hsl) {
        const max = red > green ? (red > blue ? red : blue) : green > blue ? green : blue
        const min = red < green ? (red < blue ? red : blue) : green < blue ? green : blue
        const sum = max + min
        const delta = max - min
        const lightness = Math.max(0, Math.min(1, sum / 510 + hsl.lightness))
        if (delta === 0) red = green = blue = (lightness * 255 + 0.5) | 0
        else {
          const saturation = Math.max(
            0,
            Math.min(1, (delta / (sum > 255 ? 510 - sum : sum)) * hsl.saturation)
          )
          // The new channels span `low` to `low + chroma`, in bytes, plus the rounding half.
          const chroma = saturation * (1 - Math.abs(2 * lightness - 1)) * 255
          const low = lightness * 255 - chroma / 2 + 0.5
          if (hsl.hue === 0) {
            // The hue is where each channel sits between the lowest and the highest.
            const scale = chroma / delta
            red = (low + (red - min) * scale) | 0
            green = (low + (green - min) * scale) | 0
            blue = (low + (blue - min) * scale) | 0
          } else {
            let hue =
              hsl.hue +
              (max === red
                ? (green - blue) / delta + (green < blue ? 6 : 0)
                : max === green
                  ? (blue - red) / delta + 2
                  : (red - green) / delta + 4)
            if (hue >= 6) hue -= 6
            red = (low + chroma * Math.max(0, Math.min(1, Math.abs(hue - 3) - 1))) | 0
            green = (low + chroma * Math.max(0, Math.min(1, 2 - Math.abs(hue - 2)))) | 0
            blue = (low + chroma * Math.max(0, Math.min(1, 2 - Math.abs(hue - 4)))) | 0
          }
        }
      }
      if (contrast) {
        red = contrast[red]!
        green = contrast[green]!
        blue = contrast[blue]!
      }
      dst[rowStart + x] = (color & 0xff000000) | (blue << 16) | (green << 8) | red
    }
  }
}
