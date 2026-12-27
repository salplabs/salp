export type BedrockHexColor = [number, number, number, number]

const defaultColor: BedrockHexColor = [1, 1, 1, 1]

/**
 * Parse a Bedrock-style hex color (#RGB, #RRGGBB, #AARRGGBB) into normalized RGBA.
 * Returns `null` when the string is not a valid hex color.
 */
export function parseBedrockHexColor(value: string): BedrockHexColor | null {
  const raw = value.trim().replace(/^#/, '')
  if (!/^[0-9a-f]+$/i.test(raw)) return null
  const normalized =
    raw.length === 3 || raw.length === 4 ? [...raw].map(entry => `${entry}${entry}`).join('') : raw
  if (normalized.length === 8) {
    return [
      Number.parseInt(normalized.slice(2, 4), 16) / 255,
      Number.parseInt(normalized.slice(4, 6), 16) / 255,
      Number.parseInt(normalized.slice(6, 8), 16) / 255,
      Number.parseInt(normalized.slice(0, 2), 16) / 255
    ]
  }
  if (normalized.length === 6) {
    return [
      Number.parseInt(normalized.slice(0, 2), 16) / 255,
      Number.parseInt(normalized.slice(2, 4), 16) / 255,
      Number.parseInt(normalized.slice(4, 6), 16) / 255,
      1
    ]
  }
  return null
}

export function parseBedrockHexColorOrDefault(
  value: string,
  fallback: BedrockHexColor = defaultColor
): BedrockHexColor {
  return parseBedrockHexColor(value) ?? fallback
}
