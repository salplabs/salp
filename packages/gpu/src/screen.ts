import type { Gpu } from './connection'
import { isWebKit } from './webKit'

/** Sizes are multiples of this, so that hardly any step of resizing a window needs another canvas. */
const STEP = 256
/**
 * A canvas takes turns with three buffers. When the GPU is late, WebKit shows one all the same, and
 * until they all were drawn to, that can be an empty one.
 */
const BUFFERS = isWebKit() ? 3 : 0

const stepAbove = (size: number) => Math.ceil(size / STEP) * STEP

/** A canvas that may be larger than what is visible. It stays invisible while it could flicker. */
export class Screen {
  readonly canvas = document.createElement('canvas')
  private readonly context: GPUCanvasContext
  private texture: GPUTexture | undefined
  private emptyBuffers = BUFFERS

  /** The size is in device pixels. */
  constructor({ device, format }: Gpu, width: number, height: number) {
    const { canvas } = this
    canvas.width = stepAbove(width)
    canvas.height = stepAbove(height)
    canvas.style.cssText = `position:absolute;left:0;top:0;opacity:${this.isFilled ? 1 : 0}`
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('The page has no more room for the GPU')
    this.context = context
    // The DOM draws the background, because an opaque canvas is black before its first frame.
    context.configure({ device, format, alphaMode: 'premultiplied' })
  }

  fits(width: number, height: number): boolean {
    const { canvas } = this
    const isBetween = (size: number, needed: number) => size >= needed && size < needed + 2 * STEP
    return isBetween(canvas.width, width) && isBetween(canvas.height, height)
  }

  /** Whether it had something to show in all buffers. */
  get isFilled(): boolean {
    return !this.emptyBuffers
  }

  /** What the next frame is drawn to. */
  nextTexture(): GPUTexture {
    const texture = this.context.getCurrentTexture()
    // Two frames in the same task go to the same buffer.
    if (texture !== this.texture && this.emptyBuffers) this.emptyBuffers--
    this.texture = texture
    return texture
  }

  show(): void {
    this.canvas.style.opacity = '1'
  }

  dispose(): void {
    this.canvas.remove()
    this.context.unconfigure()
  }
}

/** A canvas of a size in device pixels: the spare one if it fits, because a new one starts empty. */
export function takeScreen(gpu: Gpu, width: number, height: number): Screen {
  const { spareScreen: spare } = gpu
  if (!spare?.fits(width, height)) return new Screen(gpu, width, height)
  gpu.spareScreen = undefined
  return spare
}

/** Keeps a canvas for whoever opens next, in place of the one that was kept so far. */
export function returnScreen(gpu: Gpu, screen: Screen): void {
  if (!screen.isFilled) {
    screen.dispose()
    return
  }
  gpu.spareScreen?.dispose()
  screen.canvas.remove()
  gpu.spareScreen = screen
}
