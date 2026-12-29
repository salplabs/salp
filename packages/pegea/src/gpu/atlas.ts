import { isWebKit } from '@salpland/gpu'
import { MOST_LINES, OWN_COLOR, packGlyph, WIDEST_GLYPH } from './shader'

const WIDTH = 2048
/** Height at first, for some thousand glyphs, and at most. Chinese text needs the most. */
const HEIGHT = 1024
const LARGEST_HEIGHT = 4096
/** Glyphs may reach a little beyond their advance, for example in italics. */
const PADDING = 2
const STYLED_PADDING = 6
/** Text is not aligned to whole pixels, so ASCII glyphs exist at this many positions in a pixel. */
export const SUBPIXELS = 4
const ASCII = 128
/** Only these can have colors of their own. Digits count as emoji, but not as pictographs. */
const PICTOGRAPH = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

export const FONT_SMOOTHING = '-webkit-font-smoothing'

/** A place that no glyph has, because a glyph is never empty. */
export const NO_GLYPH = 0

/**
 * A canvas for one line of glyphs. Chromium takes 50 ms to start the first canvas that could be in
 * the page, and a tenth of that for any other one.
 */
function createContext(height: number): Context {
  const canvas = isWebKit()
    ? Object.assign(document.createElement('canvas'), { width: WIDTH, height })
    : new OffscreenCanvas(WIDTH, height)
  return canvas.getContext('2d', { willReadFrequently: true }) as Context
}

/**
 * Every glyph that was drawn so far, in one texture. A glyph is one integer with its place in the
 * texture, ready for the GPU once a color is added to it. ASCII characters find theirs with one
 * array lookup.
 */
export class GlyphAtlas {
  /** Replaced by a larger one when it is full. */
  texture: GPUTexture
  /** Surfaces that draw with these glyphs. */
  users = 0
  /** Goes up when all glyphs lose their places. */
  generation = 1
  /** Set when a glyph did not fit the largest texture, which means that the frame has to be drawn again. */
  overflowed = false

  private readonly ascii = new Int32Array(ASCII * SUBPIXELS)
  private readonly clusters = new Map<string, number>()
  private readonly variants: (GlyphFace | undefined)[] = []
  /** All faces share the texture, advances and baseline. */
  face(style: number): GlyphFace | GlyphAtlas {
    return style
      ? (this.variants[style] ??= new GlyphFace((text, shift) =>
          this.rasterize(text, shift, style)
        ))
      : this
  }
  private readonly advances = new Map<string, number>()
  private nextLeft = 0
  private nextLine = 0
  /** Glyphs of the current line that start before this are in the texture already. */
  private sentLeft = 0
  private baseline = 0
  /** The line of the texture that is being filled. */
  private readonly context: Context

  /** All sizes are in device pixels. */
  constructor(
    private readonly device: GPUDevice,
    private readonly font: string,
    readonly height: number,
    private readonly scale: number,
    private readonly smoothing: string
  ) {
    this.texture = this.createTexture(HEIGHT)
    this.context = createContext(height)
    this.readFont()
  }

  /** Has to be called again when the font has loaded, because until then another one stands in. */
  readFont(): void {
    const { context, height } = this
    const { canvas } = context
    // On macOS, letters in a canvas are a third bolder than those of the page, unless it is told
    // otherwise: WebKit follows the style of a canvas in the page, Chromium this property.
    if (canvas instanceof HTMLCanvasElement) {
      canvas.style.cssText = `position:absolute;${FONT_SMOOTHING}:${this.smoothing}`
      document.body.append(canvas)
      context.font = this.font
      canvas.remove()
    } else {
      context.font = this.font
      if (this.smoothing === 'antialiased') context.textRendering = 'geometricPrecision'
    }
    context.fontKerning = 'none'
    context.fillStyle = '#fff'
    this.advances.clear()
    this.reset()
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } =
      context.measureText('0')
    this.baseline = Math.round((height - ascent - descent) / 2 + ascent)
  }

  private createTexture(height: number): GPUTexture {
    const { TEXTURE_BINDING, COPY_DST, COPY_SRC } = GPUTextureUsage
    return this.device.createTexture({
      size: [WIDTH, height],
      format: 'rgba8unorm',
      usage: TEXTURE_BINDING | COPY_DST | COPY_SRC
    })
  }

  /** Continues in a larger texture, where all glyphs keep their places. */
  private enlarge(): void {
    const { device, texture } = this
    this.texture = this.createTexture(texture.height * 2)
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToTexture({ texture }, { texture: this.texture }, [WIDTH, texture.height])
    device.queue.submit([encoder.finish()])
    texture.destroy()
  }

  reset(): void {
    this.nextLeft = this.nextLine = this.sentLeft = 0
    this.overflowed = false
    this.generation++
    this.ascii.fill(NO_GLYPH)
    this.clusters.clear()
    this.variants.length = 0
  }

  /** Draws what nearly every text consists of, so that the first frame does not have to. */
  prepare(): void {
    for (let slot = 33 * SUBPIXELS; slot < 127 * SUBPIXELS; slot++)
      this.character(Math.floor(slot / SUBPIXELS), slot % SUBPIXELS)
    this.flush()
  }

  /** `position` counts from 0 to {@link SUBPIXELS} within a pixel. */
  character(code: number, position: number): number {
    const slot = code * SUBPIXELS + position
    return (
      this.ascii[slot]! ||
      (this.ascii[slot] = this.rasterize(String.fromCharCode(code), position / SUBPIXELS))
    )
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

  /** Sends new glyphs to the GPU, all at once because reading the canvas back is slow. */
  flush(): void {
    const { sentLeft: left, height } = this
    const width = this.nextLeft - left
    if (!width) return
    this.device.queue.writeTexture(
      { texture: this.texture, origin: [left, this.nextLine * height] },
      this.context.getImageData(left, 0, width, height).data,
      { bytesPerRow: width * 4 },
      [width, height]
    )
    this.sentLeft = this.nextLeft
  }

  private rasterize(cluster: string, shift: number, style = 0): number {
    const { context, height } = this
    const width = Math.min(
      height * 4,
      WIDEST_GLYPH,
      Math.ceil(this.advance(cluster) * this.scale + shift) + (style ? STYLED_PADDING : PADDING) * 2
    )
    if (this.nextLeft + width > WIDTH) {
      this.flush()
      this.nextLeft = this.sentLeft = 0
      this.nextLine++
    }
    if ((this.nextLine + 1) * height > this.texture.height && this.texture.height < LARGEST_HEIGHT)
      this.enlarge()
    if (this.nextLine >= MOST_LINES || (this.nextLine + 1) * height > this.texture.height) {
      this.overflowed = true
      return NO_GLYPH
    }
    const left = this.nextLeft
    this.nextLeft += width
    // Also cuts off what the glyph before drew beyond its own place.
    context.clearRect(left, 0, width, height)
    if (style) {
      context.font = (style & 2 ? 'italic ' : '') + (style & 1 ? 'bold ' : '') + this.font
      context.fillText(
        cluster,
        left + STYLED_PADDING + shift,
        this.baseline,
        width - 2 * STYLED_PADDING
      )
      context.font = this.font
    } else context.fillText(cluster, left + PADDING + shift, this.baseline)
    const hasColors =
      PICTOGRAPH.test(cluster) && isColored(context.getImageData(left, 0, width, height).data)
    return packGlyph(left, this.nextLine, width) | (hasColors ? OWN_COLOR : 0)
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

export const STYLED_OFFSET = -STYLED_PADDING

class GlyphFace {
  private readonly ascii = new Int32Array(ASCII * SUBPIXELS)
  private readonly clusters = new Map<string, number>()
  constructor(private readonly draw: (cluster: string, shift: number) => number) {}
  character(code: number, position: number) {
    const at = code * SUBPIXELS + position
    return (this.ascii[at] ||= this.draw(String.fromCharCode(code), position / SUBPIXELS))
  }
  cluster(text: string) {
    let glyph = this.clusters.get(text)
    if (glyph === undefined) this.clusters.set(text, (glyph = this.draw(text, 0)))
    return glyph
  }
}
