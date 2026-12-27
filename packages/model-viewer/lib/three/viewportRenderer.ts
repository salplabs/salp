/**
 * A viewport's renderer. Browsers keep only a few WebGL contexts alive (about
 * 16) and drop the oldest past that, so viewports share one renderer per
 * window: each renders into the shared offscreen canvas at its own size and
 * copies the frame onto its visible canvas. A canvas that already holds a
 * WebGL context (or a host without 2D canvases) renders on its own instead.
 */
import { Camera, Object3D, Vector2, WebGLRenderer } from 'three'

type Shared = { renderer: WebGLRenderer; users: number }
const shared = new Map<string, Shared>()

function acquire(antialias: boolean): WebGLRenderer {
  const key = antialias ? 'aa' : 'plain'
  let entry = shared.get(key)
  if (!entry) {
    entry = {
      renderer: new WebGLRenderer({
        canvas: document.createElement('canvas'),
        antialias,
        alpha: true,
        powerPreference: 'high-performance'
      }),
      users: 0
    }
    shared.set(key, entry)
  }
  entry.users++
  return entry.renderer
}

function release(renderer: WebGLRenderer) {
  for (const [key, entry] of shared)
    if (entry.renderer === renderer && --entry.users <= 0) {
      shared.delete(key)
      entry.renderer.dispose()
      // The offscreen canvas is ours alone; give its context back at once.
      entry.renderer.forceContextLoss()
    }
}

export class ViewportRenderer {
  /** The WebGL renderer drawing: shared, or the canvas's own. */
  readonly gl: WebGLRenderer
  private readonly copy: CanvasRenderingContext2D | null
  private width = 1
  private height = 1
  private pixelRatio = 1
  private disposed = false

  constructor(
    private readonly canvas: HTMLCanvasElement,
    options: { antialias: boolean; alpha: boolean; share: boolean }
  ) {
    const copy = options.share ? canvas.getContext('2d') : null
    this.copy = copy
    this.gl = copy
      ? acquire(options.antialias)
      : new WebGLRenderer({
          canvas,
          antialias: options.antialias,
          alpha: options.alpha,
          powerPreference: 'high-performance'
        })
  }

  setPixelRatio(ratio: number) {
    this.pixelRatio = ratio
    if (!this.copy) this.gl.setPixelRatio(ratio)
  }

  setSize(width: number, height: number) {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    if (!this.copy) return this.gl.setSize(this.width, this.height, true)
    this.canvas.width = Math.floor(this.width * this.pixelRatio)
    this.canvas.height = Math.floor(this.height * this.pixelRatio)
    this.canvas.style.width = `${this.width}px`
    this.canvas.style.height = `${this.height}px`
  }

  render(scene: Object3D, camera: Camera) {
    if (this.disposed) return
    const gl = this.gl
    if (!this.copy) return gl.render(scene, camera)
    // The shared buffer only grows, so viewports of different sizes drawing in
    // turn never reallocate it; each draws into its bottom-left corner.
    if (gl.getPixelRatio() !== 1) gl.setPixelRatio(1)
    const width = this.canvas.width
    const height = this.canvas.height
    const size = gl.getSize(SIZE)
    if (size.x < width || size.y < height)
      gl.setSize(Math.max(size.x, width), Math.max(size.y, height), false)
    const buffer = gl.getSize(SIZE)
    gl.setRenderTarget(null)
    gl.setViewport(0, 0, width, height)
    gl.setScissor(0, 0, width, height)
    gl.setScissorTest(true)
    gl.render(scene, camera)
    gl.setScissorTest(false)
    // Copy within the same task, before the drawing buffer is presented and cleared.
    this.copy.globalCompositeOperation = 'copy'
    this.copy.drawImage(gl.domElement, 0, buffer.y - height, width, height, 0, 0, width, height)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.copy) release(this.gl)
    // An own renderer keeps its context: forcing its loss poisons the canvas for remounts.
    else this.gl.dispose()
  }
}

const SIZE = new Vector2()
