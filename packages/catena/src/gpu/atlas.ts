import type { Gpu } from '@salplabs/gpu'
import { fontOf, type Glyphs } from '../text'
import { FONT_SIZE } from '../scene'
import { grown } from '../graph'
import { Mirror } from './mirror'

const WIDTH = 1024
const LARGEST_HEIGHT = 4096
/** Around every glyph, so that scaling one never shows its neighbor. */
const PADDING = 2
/** How many glyphs may be drawn in a frame, which takes about a millisecond. */
const PER_FRAME = 48
/** 32-bit numbers per glyph: left and top, width and height, all in pixels of the texture. */
const PLACE = 2

/** Sizes of the text that are kept, so that zooming back and forth is free. */
const MOST_ATLASES = 4

/** The size of the text on the screen in device pixels, in halves. */
export const sizeAt = (scale: number, density: number): number =>
  Math.min(Math.round(Math.max(scale, 0.5) * density * FONT_SIZE * 2) / 2, 128)

/**
 * The glyphs in a size, which all graphs that a device draws have in common, or nothing if there are
 * none yet and none should be made.
 */
export function atlasOf(
  { atlases, gpu }: { atlases: Atlas[]; gpu: Gpu },
  glyphs: Glyphs,
  size: number,
  isMade = true
): Atlas | undefined {
  let atlas = atlases.find(atlas => atlas.glyphs === glyphs && atlas.size === size)
  if (atlas || !isMade) return atlas
  const old = atlases.findIndex(({ users }) => !users)
  if (old >= 0 && atlases.length >= MOST_ATLASES) atlases.splice(old, 1)[0]!.dispose()
  atlases.push((atlas = new Atlas(gpu.device, glyphs, size)))
  return atlas
}

/** The glyphs in one size. Another zoom gets another atlas, and this one is scaled until it is ready. */
export class Atlas {
  texture: GPUTexture
  /** Where every glyph is, for the shader. */
  readonly places: Mirror
  /** How many graphs draw with it. */
  users = 0
  /** Changes whenever the texture or the buffer is another one. */
  revision = 0
  /** Glyphs up to this one are drawn. */
  ready = 1
  readonly height: number
  #data = new Int32Array(512 * PLACE)
  #left = 0
  #top = 0
  readonly #context: OffscreenCanvasRenderingContext2D
  readonly baseline: number
  #weight = -1

  /** `size` is the size of the font in device pixels. */
  constructor(
    private readonly device: GPUDevice,
    readonly glyphs: Glyphs,
    readonly size: number
  ) {
    this.height = Math.ceil(size * 1.5) + PADDING * 2
    this.#context = readback(WIDTH, this.height)
    this.#context.fillStyle = '#fff'
    this.baseline = Math.round(PADDING + size * 1.1)
    this.texture = this.#createTexture(this.height)
    this.places = new Mirror(device, () => this.revision++)
    this.places.fit(this.#data)
  }

  get isComplete(): boolean {
    return this.ready === this.glyphs.count
  }

  /**
   * Draws some of the missing glyphs, or all of them if the text could not be shown otherwise.
   * Returns whether they fit. Those that don't stay invisible, and count as drawn.
   */
  fill(all: boolean): boolean {
    const { glyphs, height } = this
    const context = this.#context
    const end = all ? glyphs.count : Math.min(glyphs.count, this.ready + PER_FRAME)
    if (this.ready === end) return true
    if (end * PLACE > this.#data.length) this.#data = grown(this.#data, end * PLACE)
    // A new buffer needs the places of all glyphs.
    const first = this.places.fit(this.#data) ? 0 : this.ready * PLACE
    let start = this.#left
    for (let glyph = this.ready; glyph < end; glyph++) {
      const width = Math.min(
        WIDTH,
        Math.ceil((glyphs.advances[glyph]! / FONT_SIZE) * this.size) + PADDING * 2 + 2
      )
      if (this.#left + width > WIDTH) {
        this.#send(start)
        this.#left = start = 0
        this.#top += height
      }
      if (this.#top + height > LARGEST_HEIGHT) break
      const weight = glyphs.weights[glyph]!
      if (weight !== this.#weight) {
        context.font = fontOf(glyphs.family, weight, this.size)
        this.#weight = weight
      }
      context.clearRect(this.#left, 0, width, height)
      context.fillText(glyphs.clusters[glyph]!, this.#left + PADDING, this.baseline)
      this.#data[glyph * PLACE] = this.#left | (this.#top << 16)
      this.#data[glyph * PLACE + 1] = width | (height << 16)
      this.#left += width
    }
    this.#send(start)
    this.device.queue.writeBuffer(
      this.places.buffer,
      first * 4,
      this.#data,
      first,
      end * PLACE - first
    )
    this.ready = end
    return this.#top + height <= LARGEST_HEIGHT
  }

  #send(left: number): void {
    const { device, height } = this
    const top = this.#top
    const width = this.#left - left
    if (!width) return
    if (top + height > this.texture.height) this.#enlarge(top + height)
    const { data } = this.#context.getImageData(left, 0, width, height)
    // Only how much of a pixel is covered matters, and a quarter of the memory holds that.
    // Compact into the pixels just read. Each source byte is ahead of its destination.
    const coverage = new Uint8Array(data.buffer, data.byteOffset, width * height)
    for (let at = 0; at < coverage.length; at++) coverage[at] = data[at * 4 + 3]!
    device.queue.writeTexture(
      { texture: this.texture, origin: [left, top] },
      coverage,
      { bytesPerRow: width },
      [width, height]
    )
  }

  #enlarge(height: number): void {
    const { device, texture } = this
    this.texture = this.#createTexture(
      Math.min(LARGEST_HEIGHT, Math.max(height, texture.height * 2))
    )
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToTexture({ texture }, { texture: this.texture }, [WIDTH, texture.height])
    device.queue.submit([encoder.finish()])
    texture.destroy()
    this.revision++
  }

  #createTexture(height: number): GPUTexture {
    const { TEXTURE_BINDING, COPY_DST, COPY_SRC } = GPUTextureUsage
    return this.device.createTexture({
      size: [WIDTH, height],
      format: 'r8unorm',
      usage: TEXTURE_BINDING | COPY_DST | COPY_SRC
    })
  }

  dispose(): void {
    this.texture.destroy()
    this.places.buffer.destroy()
  }
}

/**
 * A CPU canvas for pixels that will be read back and uploaded. It is not an element, because the
 * first one of those keeps the page busy for a whole frame.
 */
export function readback(width: number, height: number): OffscreenCanvasRenderingContext2D {
  return new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!
}
