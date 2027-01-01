import { boundsOf, clamp, nodesIn, Visible } from './geometry'
import type { Graph } from './graph'
import { Scene } from './scene'

const SMALLEST_SCALE = 0.05
const LARGEST_SCALE = 3
/** The camera counts as still after this long. */
const REST_MS = 120
const GLIDE_MS = 160
/** CSS pixels around the nodes when all of them are shown. */
const FIT_MARGIN = 48

/** The viewport of a graph. Movement schedules a frame and one notification at rest. */
export abstract class GraphCamera {
  protected abstract readonly host: { rested?(): void }
  abstract readonly invalidate: () => void

  readonly scene: Scene
  protected readonly found = new Visible()
  /** The size of something in the bottom right corner that should not cover what {@link fit} shows. */
  corner = { width: 0, height: 0 }
  /** Shows all nodes as soon as there are some and the view has a size. */
  shouldFit = false
  /** The smallest scale to start with. If not everything fits then, the view starts at the top left. */
  startScale = 0
  protected restTimer: ReturnType<typeof setTimeout> | undefined
  protected glide?: () => void

  constructor(readonly graph: Graph) {
    this.scene = new Scene(graph)
  }

  #move(): void {
    this.scene.isMoving = true
    clearTimeout(this.restTimer)
    this.restTimer = setTimeout(this.#onRest, REST_MS)
    this.invalidate()
  }

  readonly #onRest = (): void => {
    this.scene.isMoving = false
    this.invalidate()
    this.host.rested?.()
  }

  /** Moves the camera there over a few frames, so that nobody loses track of where they are. */
  glideTo(x: number, y: number, scale = this.scene.scale): void {
    const { scene } = this
    if (!scene.width || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== false)
      return this.lookAt(x, y, scale)
    const { x: fromX, y: fromY, scale: fromScale } = scene
    const start = performance.now()
    const target = clamp(scale, SMALLEST_SCALE, LARGEST_SCALE)
    this.glide = () => {
      const time = Math.min((performance.now() - start) / GLIDE_MS, 1)
      const part = 1 - (1 - time) ** 3
      scene.scale = fromScale * (target / fromScale) ** part
      // Interpolate the center of the viewport while zooming.
      const shift = ((1 - part) / fromScale + part / target - 1 / scene.scale) / 2
      scene.x = fromX + (x - fromX) * part + scene.width * shift
      scene.y = fromY + (y - fromY) * part + scene.height * shift
      if (time === 1) this.glide = undefined
      this.#move()
    }
    this.#move()
  }

  lookAt(x: number, y: number, scale = this.scene.scale): void {
    const { scene } = this
    this.glide = undefined
    scene.scale = clamp(scale, SMALLEST_SCALE, LARGEST_SCALE)
    scene.x = x
    scene.y = y
    this.#move()
  }

  pan(dx: number, dy: number): void {
    const { x, y, scale } = this.scene
    this.lookAt(x + dx / scale, y + dy / scale)
  }

  /** Keeps the point at `x` and `y`, in CSS pixels of the view, where it is. */
  zoom(factor: number, x: number, y: number): void {
    const { scene } = this
    const scale = clamp(scene.scale * factor, SMALLEST_SCALE, LARGEST_SCALE)
    this.lookAt(
      scene.x + (x / scene.scale - x / scale),
      scene.y + (y / scene.scale - y / scale),
      scale
    )
  }

  /** Shows all nodes, or those that are selected. */
  fit(onlySelected = false, isGliding = true, smallest = 0): void {
    const { graph, scene } = this
    const { left, top, right, bottom } = boundsOf(graph, onlySelected)
    if (left > right) return
    const { width: cornerWidth, height: cornerHeight } = this.corner
    const margin = Math.min(FIT_MARGIN, scene.height / 10)
    let x = 0
    let y = 0
    let scale = 0
    // The largest of three: ignoring the corner if nothing gets there, or staying left of or above it.
    for (let way = 0; way < 3; way++) {
      const width = scene.width - (way === 1 ? cornerWidth : 0)
      const height = scene.height - (way === 2 ? cornerHeight : 0)
      const next = Math.max(
        SMALLEST_SCALE,
        Math.min((width - margin * 2) / (right - left), (height - margin * 2) / (bottom - top), 1)
      )
      if (next <= scale) continue
      const startX = (left + right - width / next) / 2
      const startY = (top + bottom - height / next) / 2
      const endX = startX + width / next
      const endY = startY + height / next
      const isCovered =
        !way &&
        cornerWidth &&
        nodesIn(
          graph,
          endX - cornerWidth / next,
          endY - cornerHeight / next,
          endX,
          endY,
          this.found
        )
      if (isCovered) continue
      x = startX
      y = startY
      scale = next
      if (!way) break
    }
    if (scale < smallest) {
      scale = smallest
      x = left - margin / scale
      y = top - margin / scale
    }
    if (isGliding) this.glideTo(x, y, scale)
    else this.lookAt(x, y, scale)
  }
}
