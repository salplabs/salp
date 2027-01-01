import {
  packHex,
  packRgba,
  unpackRgba,
  packedToHex,
  pixelView
} from '@salplabs/editor-texture/sprite'
import type { Palette, Rgba } from '~/workbench/agent/tools/textureToolkit'

function parseHex(value: string): Rgba | null {
  const color = packHex(value.trim())
  return color === null ? null : unpackRgba(color)
}

export function rgbaHex(rgba: Rgba | readonly number[]): string {
  return packedToHex(packRgba(rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]))
}

export function parsePalette(value: unknown): Palette | string {
  const palette: Palette = new Map()
  if (value === undefined || value === null) return palette
  if (typeof value !== 'object' || Array.isArray(value))
    return 'palette must map names to #RRGGBB or #RRGGBBAA colors.'
  for (const [name, color] of Object.entries(value as Record<string, unknown>)) {
    const rgba = typeof color === 'string' ? parseHex(color) : null
    if (!rgba) return `Palette color "${name}" must be #RRGGBB or #RRGGBBAA.`
    palette.set(name, rgba)
  }
  return palette
}

/** A palette name, `#RRGGBB(AA)` or `transparent`. With a strict palette, only palette colors pass. */
export function resolveColor(value: unknown, palette: Palette, strict: boolean): Rgba | string {
  if (typeof value !== 'string' || !value.trim()) return 'color must be a palette name or #RRGGBB.'
  const named = palette.get(value)
  if (named) return named
  const rgba = value === 'transparent' ? ([0, 0, 0, 0] as Rgba) : parseHex(value)
  if (!rgba) return `Unknown color "${value}". Use a palette name or #RRGGBB.`
  if (
    strict &&
    rgba[3] > 0 &&
    ![...palette.values()].some(entry => entry.every((channel, index) => channel === rgba[index]))
  ) {
    return `${value} is not in the palette. Use one of: ${[...palette.keys()].join(', ')}.`
  }
  return rgba
}

/** Most frequent colors first, for summaries and style references. */
export function colorHistogram(image: ImageData, limit = 16): { hex: string; count: number }[] {
  const counts = new Map<number, number>()
  for (const pixel of pixelView(image.data)) {
    if (pixel >>> 24) counts.set(pixel, (counts.get(pixel) ?? 0) + 1)
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => ({ hex: packedToHex(key), count }))
}

export function uniqueColorCount(image: ImageData): number {
  const seen = new Set<number>()
  for (const pixel of pixelView(image.data)) if (pixel >>> 24) seen.add(pixel)
  return seen.size
}

export function transparentShare(image: ImageData): number {
  let clear = 0
  for (let index = 3; index < image.data.length; index += 4) if (image.data[index] === 0) clear++
  return clear / (image.width * image.height)
}

/** Distinct, muted colors for bones that have none given. */
export function boneColors(bones: readonly string[], given: Palette): Map<string, Rgba> {
  const colors = new Map<string, Rgba>()
  bones.forEach((bone, index) => {
    const named = given.get(bone)
    if (named) {
      colors.set(bone, named)
      return
    }
    const hue = (index * 137.508) % 360
    const [r, g, b] = hslToRgb(hue, 0.35, 0.55)
    colors.set(bone, [r, g, b, 255])
  })
  return colors
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation
  const segment = hue / 60
  const second = chroma * (1 - Math.abs((segment % 2) - 1))
  const [r, g, b] =
    segment < 1
      ? [chroma, second, 0]
      : segment < 2
        ? [second, chroma, 0]
        : segment < 3
          ? [0, chroma, second]
          : segment < 4
            ? [0, second, chroma]
            : segment < 5
              ? [second, 0, chroma]
              : [chroma, 0, second]
  const match = lightness - chroma / 2
  return [
    Math.round((r + match) * 255),
    Math.round((g + match) * 255),
    Math.round((b + match) * 255)
  ]
}
