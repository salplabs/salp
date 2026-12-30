import type { Gpu } from './connection'
import { BUFFERS } from './webKit'

/** Sizes are multiples of this, so that hardly any step of resizing a window needs another canvas. */
const STEP = 256
const stepAbove = (size: number) => Math.ceil(size / STEP) * STEP
const fits = (size: number, needed: number) => size >= needed && size < needed + 2 * STEP

/** A canvas that may be larger than what is visible. It stays invisible while it could flicker. */
export class Screen {
  readonly canvas = document.createElement('canvas')
  private readonly context: GPUCanvasContext
  private texture: GPUTexture | undefined
  private outdatedBuffers = BUFFERS
  /** Whether it had something to show in all buffers. */
  isFilled = !BUFFERS

  /** The size is in device pixels. */
  constructor({ device, format }: Gpu, width: number, height: number) {
    const { canvas } = this
    canvas.width = stepAbove(width)
    canvas.height = stepAbove(height)
    canvas.style.cssText = `position:absolute;top:0;left:0;opacity:${+this.isFilled}`
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('WebGPU unavailable.')
    this.context = context
    // The DOM draws the background, because an opaque canvas is black before its first frame.
    context.configure({ device, format, alphaMode: 'premultiplied' })
  }

  fits(width: number, height: number): boolean {
    const { canvas } = this
    return fits(canvas.width, width) && fits(canvas.height, height)
  }

  /** Whether no buffer is empty or has a frame from before {@link outdate}. */
  get isCurrent(): boolean {
    return !this.outdatedBuffers
  }

  /** Says that older frames look wrong now, for example in the colors of another theme. */
  outdate(): void {
    this.outdatedBuffers = BUFFERS
  }

  /** What the next frame is drawn to. */
  nextTexture(): GPUTexture {
    const texture = this.context.getCurrentTexture()
    // Two frames in the same task go to the same buffer. During a view transition, WebKit can drop
    // frames, so those that replace older ones only count after it.
    if (
      this.outdatedBuffers &&
      texture !== this.texture &&
      !(this.isFilled && document.activeViewTransition)
    ) {
      if (!--this.outdatedBuffers) this.isFilled = true
      this.texture = texture
    }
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
