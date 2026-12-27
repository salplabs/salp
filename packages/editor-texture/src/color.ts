export type Rgba = [number, number, number, number]

function clampPercentage(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)))
}

/** Expand shorthand hex digits (`abc` → `aabbcc`, `abcd` → `aabbbccd`). */
export function expandHexDigits(hex: string): string {
  return hex.length === 3 || hex.length === 4
    ? [...hex].map(channel => `${channel}${channel}`).join('')
    : hex
}

/** RGB (0–255 channels) to HSL with hue in [0, 1). */
export function rgbToHsl(red: number, green: number, blue: number): [number, number, number] {
  const r = red / 255
  const g = green / 255
  const b = blue / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const lightness = (max + min) / 2
  if (max === min) return [0, 0, lightness]
  const delta = max - min
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min)
  let hue: number
  if (max === r) hue = ((g - b) / delta + (g < b ? 6 : 0)) / 6
  else if (max === g) hue = ((b - r) / delta + 2) / 6
  else hue = ((r - g) / delta + 4) / 6
  return [hue, saturation, lightness]
}

export function alphaToPercentage(alpha: number): number {
  return clampPercentage((alpha / 255) * 100)
}

export function alphaPercentageToHex(value: number): string {
  return Math.round((clampPercentage(value) / 100) * 255)
    .toString(16)
    .padStart(2, '0')
}

/**
 * Parse a typed or pasted hex color: `#rgb`, `#rgba`, `#rrggbb`, or
 * `#rrggbbaa`, with or without `#`, surrounding whitespace, or quotes.
 * `opacity` is null when the input carries no alpha channel.
 */
export function parseHexColorInput(
  value: string
): { color: string; opacity: number | null } | null {
  const match = value
    .trim()
    .replace(/^['"`]|['"`]$/g, '')
    .trim()
    .match(/^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
  if (!match) return null
  const hex = expandHexDigits(match[1]!.toLowerCase())
  return {
    color: `#${hex.slice(0, 6)}`,
    opacity: hex.length === 8 ? alphaToPercentage(Number.parseInt(hex.slice(6, 8), 16)) : null
  }
}
