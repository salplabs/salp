import { FRAME, HIDDEN, kindOf, SELECTED } from './graph'
import { boundsOf } from './geometry'
import { ACCENT, colorsOf, type Theme } from './scene'
import { Shapes } from './shapes'
import type { GraphView } from './view'

/** The picture is drawn again this often at most while cards move. */
const REDRAW_MS = 100
const WIDTH = 200
const HEIGHT = 130
const MARGIN = 6
/** Shapes of cards count from here on, above those of frames. */
const COLORED = 32

/**
 * Shows the whole graph in a corner. Moving the camera moves one element. The picture is only drawn
 * again when cards have changed.
 */
export class Minimap {
  readonly element = document.createElement('div')
  readonly #canvas = document.createElement('canvas')
  readonly #window = document.createElement('div')
  readonly #context = this.#canvas.getContext('2d')
  readonly #shapes = new Shapes()
  #colors: string[] = []
  #revision = -1
  #timer: ReturnType<typeof setTimeout> | undefined
  #drawnAt = -Infinity
  #left = 0
  #top = 0
  #scale = 1

  constructor(
    private readonly view: GraphView,
    theme: Theme
  ) {
    const { element } = this
    const canvas = this.#canvas
    const frame = this.#window
    element.style.cssText = `position:relative;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;touch-action:none;cursor:pointer`
    canvas.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;display:block`
    frame.style.cssText =
      'position:absolute;left:0;top:0;box-sizing:border-box;border-radius:3px;transform-origin:0 0;pointer-events:none'
    element.append(canvas, frame)
    element.addEventListener('pointerdown', this.#onDown)
    element.addEventListener('pointermove', this.#onMove)
    this.setTheme(theme)
  }

  setTheme(theme: Theme): void {
    this.#colors = colorsOf(theme)
    this.#window.style.border = `1.5px solid ${theme.accent}`
    this.#drawnAt = -Infinity
    this.#revision = -1
    this.update()
  }

  /** Has to run after every frame of the view. */
  update(): void {
    if (this.view.graph.revision !== this.#revision && this.#timer === undefined) {
      const wait = REDRAW_MS - (performance.now() - this.#drawnAt)
      if (wait <= 0) this.#draw()
      else
        this.#timer = setTimeout(() => {
          this.#draw()
          this.#place()
        }, wait)
    }
    this.#place()
  }

  #place(): void {
    const { scene } = this.view
    const x = (scene.x - this.#left) * this.#scale
    const y = (scene.y - this.#top) * this.#scale
    const width = (scene.width / scene.scale) * this.#scale
    const height = (scene.height / scene.scale) * this.#scale
    this.#window.style.transform = `translate(${x}px,${y}px)`
    this.#window.style.width = `${width}px`
    this.#window.style.height = `${height}px`
  }

  #draw(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#drawnAt = performance.now()
    this.#revision = this.view.graph.revision
    const graph = this.view.graph
    const context = this.#context
    const canvas = this.#canvas
    if (!context) return
    const { box, order, look, nodeCount } = graph
    const { left, top, right, bottom } = boundsOf(graph)
    const density = devicePixelRatio || 1
    canvas.width = WIDTH * density
    canvas.height = HEIGHT * density
    if (left > right) return
    const scale = Math.min(
      (WIDTH - MARGIN * 2) / (right - left || 1),
      (HEIGHT - MARGIN * 2) / (bottom - top || 1)
    )
    this.#scale = scale
    this.#left = (left + right - WIDTH / scale) / 2
    this.#top = (top + bottom - HEIGHT / scale) / 2
    context.scale(scale * density, scale * density)
    context.translate(-this.#left, -this.#top)
    const least = 1.5 / scale
    for (let at = 0; at < nodeCount; at++) {
      const node = order[at]!
      const bits = look[node * 2]!
      if (bits & HIDDEN) continue
      const place = node * 4
      this.#shapes.add(
        (bits & FRAME ? 0 : COLORED) + (bits & SELECTED ? ACCENT : kindOf(bits)),
        box[place]!,
        box[place + 1]!,
        Math.max(box[place + 2]!, least),
        Math.max(box[place + 3]!, least)
      )
    }
    this.#shapes.draw(context, key => {
      context.fillStyle = this.#colors[key % COLORED]!
      context.globalAlpha = key < COLORED ? 0.22 : 0.85
      context.fill()
    })
  }

  readonly #onDown = (event: PointerEvent): void => {
    if (event.button) return
    event.preventDefault()
    this.element.setPointerCapture?.(event.pointerId)
    this.#jump(event, true)
  }

  readonly #onMove = (event: PointerEvent): void => {
    if (event.buttons & 1) this.#jump(event, false)
  }

  #jump(event: PointerEvent, isGliding: boolean): void {
    const rect = this.element.getBoundingClientRect()
    const { scene } = this.view
    const x = this.#left + (event.clientX - rect.left) / this.#scale - scene.width / scene.scale / 2
    const y = this.#top + (event.clientY - rect.top) / this.#scale - scene.height / scene.scale / 2
    if (isGliding) this.view.glideTo(x, y)
    else this.view.lookAt(x, y)
  }

  dispose(): void {
    clearTimeout(this.#timer)
    this.element.remove()
  }
}
