const WIDTH = 2048
const HEIGHT = 1024
/** Glyphs may reach a little beyond their advance, for example in italics. */
const PADDING = 2
/** Text is not aligned to whole pixels, so ASCII glyphs exist at this many positions in a pixel. */
export const SUBPIXELS = 4
const ASCII = 128
const MISSING = -1

/** Mask glyphs take the color of their token. Emoji bring their own. */
export const MASK = 1
export const COLORED = 2

/**
 * Every glyph that was drawn so far, in one texture. A glyph is an index into the arrays below,
 * and ASCII characters find theirs with one array lookup.
 */
export class GlyphAtlas {
  readonly texture: GPUTexture
  left = new Uint16Array(1024)
  top = new Uint16Array(1024)
  width = new Uint16Array(1024)
  kind = new Uint8Array(1024)
  height = 0
  /** Set when a glyph did not fit, which means that the frame has to be drawn again. */
  overflowed = false

  private count = 0
  private readonly ascii = new Int32Array(ASCII * SUBPIXELS)
  private readonly clusters = new Map<string, number>()
  private readonly advances = new Map<string, number>()
  private nextLeft = 0
  private nextTop = 0
  private baseline = 0
  private scale = 1
  private readonly canvas = document.createElement('canvas')
  private readonly context = this.canvas.getContext('2d', { willReadFrequently: true })!

  constructor(private readonly device: GPUDevice) {
    this.texture = device.createTexture({
      size: [WIDTH, HEIGHT],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    })
  }

  configure(style: CSSStyleDeclaration, lineHeight: number, scale: number): void {
    this.scale = scale
    this.height = Math.round(lineHeight * scale)
    this.canvas.width = this.height * 4
    this.canvas.height = this.height
    const { context } = this
    context.font = `${parseFloat(style.fontSize) * scale}px ${style.fontFamily}`
    context.fontKerning = 'none'
    context.fillStyle = '#fff'
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } =
      context.measureText('0')
    this.baseline = Math.round((this.height - ascent - descent) / 2 + ascent)
    this.advances.clear()
    this.reset()
  }

  reset(): void {
    this.count = this.nextLeft = this.nextTop = 0
    this.overflowed = false
    this.ascii.fill(MISSING)
    this.clusters.clear()
  }

  character(code: number, subpixel: number): number {
    const slot = code * SUBPIXELS + subpixel
    const glyph = this.ascii[slot]!
    return glyph === MISSING
      ? (this.ascii[slot] = this.rasterize(String.fromCharCode(code), subpixel / SUBPIXELS))
      : glyph
  }

  /** The glyph of a character that can consist of several code points. */
  cluster(cluster: string): number {
    let glyph = this.clusters.get(cluster)
    if (glyph === undefined) this.clusters.set(cluster, (glyph = this.rasterize(cluster, 0)))
    return glyph
  }

  /** Width of a cluster in CSS pixels. */
  advance(cluster: string): number {
    let advance = this.advances.get(cluster)
    if (advance === undefined) {
      advance = this.context.measureText(cluster).width / this.scale
      this.advances.set(cluster, advance)
    }
    return advance
  }

  private rasterize(cluster: string, shift: number): number {
    const { context, canvas, height } = this
    const width = Math.min(
      canvas.width,
      Math.ceil(context.measureText(cluster).width + shift) + PADDING * 2
    )
    if (this.nextLeft + width > WIDTH) {
      this.nextLeft = 0
      this.nextTop += height
    }
    if (this.nextTop + height > HEIGHT) {
      this.overflowed = true
      return MISSING
    }
    context.clearRect(0, 0, canvas.width, height)
    context.fillText(cluster, PADDING + shift, this.baseline)
    const { data } = context.getImageData(0, 0, width, height)
    this.device.queue.writeTexture(
      { texture: this.texture, origin: [this.nextLeft, this.nextTop] },
      data,
      { bytesPerRow: width * 4 },
      [width, height]
    )
    const glyph = this.count++
    if (glyph === this.left.length) this.grow()
    this.left[glyph] = this.nextLeft
    this.top[glyph] = this.nextTop
    this.width[glyph] = width
    this.kind[glyph] = isColored(data) ? COLORED : MASK
    this.nextLeft += width
    return glyph
  }

  private grow(): void {
    const enlarge = <T extends Uint16Array | Uint8Array>(old: T, larger: T): T => {
      larger.set(old)
      return larger
    }
    const size = this.left.length * 2
    this.left = enlarge(this.left, new Uint16Array(size))
    this.top = enlarge(this.top, new Uint16Array(size))
    this.width = enlarge(this.width, new Uint16Array(size))
    this.kind = enlarge(this.kind, new Uint8Array(size))
  }
}

/** Where a glyph's image starts, relative to where the glyph is drawn. */
export const GLYPH_OFFSET = -PADDING

function isColored(pixels: Uint8ClampedArray): boolean {
  for (let at = 0; at < pixels.length; at += 4)
    if (
      pixels[at + 3]! > 64 &&
      Math.abs(pixels[at]! - pixels[at + 1]!) + Math.abs(pixels[at + 1]! - pixels[at + 2]!) > 24
    )
      return true
  return false
}
