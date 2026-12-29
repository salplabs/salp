import { fontOf, type Glyphs } from '../text'
import { FONT_SIZE } from '../scene'

const WIDTH = 1024
const LARGEST_HEIGHT = 4096
/** Around every glyph, so that scaling one never shows its neighbor. */
const PADDING = 2
/** How many glyphs may be drawn in a frame, which takes about a millisecond. */
const PER_FRAME = 48
/** 32-bit numbers per glyph: left and top, width and height, all in pixels of the texture. */
const PLACE = 2

/** The glyphs in one size. Another zoom gets another atlas, and this one is scaled until it is ready. */
export class Atlas {
  texture: GPUTexture
  /** Where every glyph is, for the shader. */
  places: GPUBuffer
  /** Changes whenever the texture or the buffer is another one. */
  revision = 0
  /** Glyphs up to this one are drawn. */
  ready = 1
  readonly height: number
  private data = new Uint32Array(512 * PLACE)
  private left = 0
  private top = 0
  private readonly context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
  private readonly baseline: number
  private weight = -1

  /** `size` is the size of the font in device pixels. */
  constructor(
    private readonly device: GPUDevice,
    private readonly glyphs: Glyphs,
    readonly size: number
  ) {
    this.height = Math.ceil(size * 1.5) + PADDING * 2
    const canvas =
      typeof OffscreenCanvas === 'undefined'
        ? Object.assign(document.createElement('canvas'), { width: WIDTH, height: this.height })
        : new OffscreenCanvas(WIDTH, this.height)
    this.context = canvas.getContext('2d', { willReadFrequently: true }) as typeof this.context
    this.context.fillStyle = '#fff'
    this.baseline = Math.round(PADDING + size * 1.1)
    this.texture = this.createTexture(256)
    this.places = this.createPlaces()
  }

  /** From the top of the line to where the letters stand, in units of the font size. */
  get ascent(): number {
    return this.baseline / this.size
  }

  get isComplete(): boolean {
    return this.ready === this.glyphs.count
  }

  /** Draws some of the missing glyphs, or all of them if the text could not be shown otherwise. */
  fill(all: boolean): void {
    const { glyphs, context, height, device } = this
    const end = all ? glyphs.count : Math.min(glyphs.count, this.ready + PER_FRAME)
    if (this.ready === end) return
    if (end * PLACE > this.data.length) {
      const data = new Uint32Array(Math.max(end * PLACE, this.data.length * 2))
      data.set(this.data)
      this.data = data
      this.places.destroy()
      this.places = this.createPlaces()
      this.revision++
    }
    let start = this.left
    for (let glyph = this.ready; glyph < end; glyph++) {
      const width = Math.min(
        WIDTH,
        Math.ceil((glyphs.advances[glyph]! / FONT_SIZE) * this.size) + PADDING * 2 + 2
      )
      if (this.left + width > WIDTH) {
        this.send(start)
        this.left = start = 0
        this.top += height
      }
      if (this.top + height > LARGEST_HEIGHT) break
      const weight = glyphs.weights[glyph]!
      if (weight !== this.weight) {
        context.font = fontOf(glyphs.family, weight, this.size)
        this.weight = weight
      }
      context.clearRect(this.left, 0, width, height)
      context.fillText(glyphs.clusters[glyph]!, this.left + PADDING, this.baseline)
      this.data[glyph * PLACE] = this.left | (this.top << 16)
      this.data[glyph * PLACE + 1] = width | (height << 16)
      this.left += width
    }
    this.send(start)
    device.queue.writeBuffer(this.places, 0, this.data)
    this.ready = end
  }

  private send(left: number): void {
    const { device, height, top } = this
    const width = this.left - left
    if (!width) return
    if (top + height > this.texture.height) this.enlarge(top + height)
    const { data } = this.context.getImageData(left, 0, width, height)
    // Only how much of a pixel is covered matters, and a quarter of the memory holds that.
    const coverage = new Uint8Array(width * height)
    for (let at = 0; at < coverage.length; at++) coverage[at] = data[at * 4 + 3]!
    device.queue.writeTexture(
      { texture: this.texture, origin: [left, top] },
      coverage,
      { bytesPerRow: width },
      [width, height]
    )
  }

  private enlarge(height: number): void {
    const { device, texture } = this
    this.texture = this.createTexture(
      Math.min(LARGEST_HEIGHT, Math.max(height, texture.height * 2))
    )
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToTexture({ texture }, { texture: this.texture }, [WIDTH, texture.height])
    device.queue.submit([encoder.finish()])
    texture.destroy()
    this.revision++
  }

  private createTexture(height: number): GPUTexture {
    const { TEXTURE_BINDING, COPY_DST, COPY_SRC } = GPUTextureUsage
    return this.device.createTexture({
      size: [WIDTH, height],
      format: 'r8unorm',
      usage: TEXTURE_BINDING | COPY_DST | COPY_SRC
    })
  }

  private createPlaces(): GPUBuffer {
    return this.device.createBuffer({
      size: this.data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    })
  }

  dispose(): void {
    this.texture.destroy()
    this.places.destroy()
  }
}
