/**
 * One pixel is one u32, read through a `Uint32Array` view of RGBA bytes. Every
 * platform the studio runs on (x86, arm64, Wasm) is little-endian, so a pixel
 * reads as `0xAABBGGRR` and byte buffers convert to pixels without a copy.
 */
export type PackedColor = number

export const TRANSPARENT: PackedColor = 0

export function packRgba(r: number, g: number, b: number, a = 255): PackedColor {
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
}

export function unpackRgba(color: PackedColor): [number, number, number, number] {
  return [color & 0xff, (color >>> 8) & 0xff, (color >>> 16) & 0xff, color >>> 24]
}

/** `#rrggbb` or `#rrggbbaa` to a packed color; `null` when the text is not hex. */
export function packHex(hex: string): PackedColor | null {
  const value = hex.startsWith('#') ? hex.slice(1) : hex
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)) return null
  const channel = (index: number) => Number.parseInt(value.slice(index, index + 2), 16)
  return packRgba(channel(0), channel(2), channel(4), value.length === 8 ? channel(6) : 255)
}

export function packedToHex(color: PackedColor): string {
  const [r, g, b, a] = unpackRgba(color)
  const hex = (value: number) => value.toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}${a === 255 ? '' : hex(a)}`
}

/** View RGBA bytes as packed pixels, copying only when the buffer is misaligned. */
export function pixelView(bytes: Uint8Array | Uint8ClampedArray): Uint32Array {
  if (bytes.byteOffset % 4 === 0)
    return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Uint32Array(copy.buffer)
}

export type BlendMode =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'add'
  | 'difference'

export const BLEND_MODES: readonly BlendMode[] = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'add',
  'difference'
]

/** Round a non-negative value half up, like `Math.round`, and clamp to a byte. */
function byte(value: number): number {
  const rounded = (value + 0.5) | 0
  return rounded > 255 ? 255 : rounded < 0 ? 0 : rounded
}

/**
 * Composite `src` over `dst` in straight alpha. `opacity` (0–255) scales the
 * source alpha. Normal mode matches the existing brush exactly: an opaque
 * source replaces, a translucent one uses source-over with rounding.
 */
export function blendPixel(
  dst: PackedColor,
  src: PackedColor,
  opacity = 255,
  mode: BlendMode = 'normal'
): PackedColor {
  const srcAlpha = opacity === 255 ? src >>> 24 : byte(((src >>> 24) * opacity) / 255)
  if (srcAlpha === 0) return dst
  const dstAlpha = dst >>> 24
  if (mode === 'normal' && (srcAlpha === 255 || dstAlpha === 0))
    return ((srcAlpha << 24) | (src & 0xffffff)) >>> 0
  const sa = srcAlpha / 255
  const da = dstAlpha / 255
  const rest = 1 - sa
  const outA = sa + da * rest
  const weight = 1 / outA
  let sr = src & 0xff
  let sg = (src >>> 8) & 0xff
  let sb = (src >>> 16) & 0xff
  const br = dst & 0xff
  const bg = (dst >>> 8) & 0xff
  const bb = (dst >>> 16) & 0xff
  if (mode !== 'normal') {
    const invDa = 1 - da
    switch (mode) {
      case 'multiply':
        sr = invDa * sr + da * ((br * sr) / 255)
        sg = invDa * sg + da * ((bg * sg) / 255)
        sb = invDa * sb + da * ((bb * sb) / 255)
        break
      case 'screen':
        sr = invDa * sr + da * (br + sr - (br * sr) / 255)
        sg = invDa * sg + da * (bg + sg - (bg * sg) / 255)
        sb = invDa * sb + da * (bb + sb - (bb * sb) / 255)
        break
      case 'overlay':
        sr =
          invDa * sr +
          da * (br <= 127.5 ? (2 * br * sr) / 255 : 255 - (2 * (255 - br) * (255 - sr)) / 255)
        sg =
          invDa * sg +
          da * (bg <= 127.5 ? (2 * bg * sg) / 255 : 255 - (2 * (255 - bg) * (255 - sg)) / 255)
        sb =
          invDa * sb +
          da * (bb <= 127.5 ? (2 * bb * sb) / 255 : 255 - (2 * (255 - bb) * (255 - sb)) / 255)
        break
      case 'darken':
        sr = invDa * sr + da * (br < sr ? br : sr)
        sg = invDa * sg + da * (bg < sg ? bg : sg)
        sb = invDa * sb + da * (bb < sb ? bb : sb)
        break
      case 'lighten':
        sr = invDa * sr + da * (br > sr ? br : sr)
        sg = invDa * sg + da * (bg > sg ? bg : sg)
        sb = invDa * sb + da * (bb > sb ? bb : sb)
        break
      case 'add':
        sr = invDa * sr + da * (br + sr > 255 ? 255 : br + sr)
        sg = invDa * sg + da * (bg + sg > 255 ? 255 : bg + sg)
        sb = invDa * sb + da * (bb + sb > 255 ? 255 : bb + sb)
        break
      case 'difference':
        sr = invDa * sr + da * (br > sr ? br - sr : sr - br)
        sg = invDa * sg + da * (bg > sg ? bg - sg : sg - bg)
        sb = invDa * sb + da * (bb > sb ? bb - sb : sb - bb)
        break
    }
  }
  return (
    ((byte(outA * 255) << 24) |
      // Same operation order as `paintPixel`, so results match it bit for bit.
      (byte((sb * sa + bb * da * rest) * weight) << 16) |
      (byte((sg * sa + bg * da * rest) * weight) << 8) |
      byte((sr * sa + br * da * rest) * weight)) >>>
    0
  )
}
