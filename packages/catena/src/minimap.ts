import { type Changes, FRAME, type Graph, HIDDEN, kindOf, SELECTED } from './graph'
import type { Theme } from './scene'
import type { GraphView } from './view'

/** The picture is drawn again this often at most while cards move. */
const REDRAW_MS = 100
const MARGIN = 6

/**
 * Shows the whole graph in a corner. Moving the camera moves one element. The picture is only drawn
 * again when cards have changed.
 */
export class Minimap {
  readonly element = document.createElement('div')
  private readonly canvas = document.createElement('canvas')
  private readonly window = document.createElement('div')
  private readonly context = this.canvas.getContext('2d')
  private readonly changes: Changes
  private readonly graph: Graph
  private timer: ReturnType<typeof setTimeout> | undefined
  private drawnAt = -Infinity
  private left = 0
  private top = 0
  private scale = 1
  private style = ''
  private shownWidth = 0
  private shownHeight = 0

  constructor(
    private readonly view: GraphView,
    private theme: Theme,
    private readonly width = 200,
    private readonly height = 130
  ) {
    this.graph = view.graph
    this.changes = this.graph.watch()
    const { element, canvas, window: frame } = this
    element.style.cssText = `position:relative;width:${width}px;height:${height}px;overflow:hidden;touch-action:none;cursor:pointer`
    canvas.style.cssText = `width:${width}px;height:${height}px;display:block`
    frame.style.cssText =
      'position:absolute;left:0;top:0;box-sizing:border-box;border-radius:3px;transform-origin:0 0;pointer-events:none'
    element.append(canvas, frame)
    element.addEventListener('pointerdown', this.onDown)
    element.addEventListener('pointermove', this.onMove)
    this.setTheme(theme)
  }

  setTheme(theme: Theme): void {
    this.theme = theme
    this.window.style.border = `1.5px solid ${theme.accent}`
    this.drawnAt = -Infinity
    this.changes.order = true
    this.update()
  }

  /** Has to run after every frame of the view. */
  update(): void {
    if (!this.changes.isEmpty && this.timer === undefined) {
      const wait = REDRAW_MS - (performance.now() - this.drawnAt)
      if (wait <= 0) this.draw()
      else
        this.timer = setTimeout(() => {
          this.draw()
          this.place()
        }, wait)
    }
    this.place()
  }

  private place(): void {
    const { scene } = this.view
    const x = (scene.x - this.left) * this.scale
    const y = (scene.y - this.top) * this.scale
    const width = (scene.width / scene.scale) * this.scale
    const height = (scene.height / scene.scale) * this.scale
    const style = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`
    if (style === this.style && width === this.shownWidth && height === this.shownHeight) return
    this.style = style
    this.shownWidth = width
    this.shownHeight = height
    this.window.style.transform = style
    this.window.style.width = `${width}px`
    this.window.style.height = `${height}px`
  }

  private draw(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.drawnAt = performance.now()
    this.changes.clear()
    const { graph, context, canvas, theme } = this
    if (!context) return
    const { box, order, look, nodeCount } = graph
    let left = Infinity
    let top = Infinity
    let right = -Infinity
    let bottom = -Infinity
    for (let at = 0; at < nodeCount; at++) {
      const place = order[at]! * 4
      left = Math.min(left, box[place]!)
      top = Math.min(top, box[place + 1]!)
      right = Math.max(right, box[place]! + box[place + 2]!)
      bottom = Math.max(bottom, box[place + 1]! + box[place + 3]!)
    }
    const density = devicePixelRatio || 1
    canvas.width = this.width * density
    canvas.height = this.height * density
    if (!nodeCount) return
    const scale = Math.min(
      (this.width - MARGIN * 2) / (right - left || 1),
      (this.height - MARGIN * 2) / (bottom - top || 1)
    )
    this.scale = scale
    this.left = (left + right - this.width / scale) / 2
    this.top = (top + bottom - this.height / scale) / 2
    this.style = ''
    context.setTransform(
      scale * density,
      0,
      0,
      scale * density,
      -this.left * scale * density,
      -this.top * scale * density
    )
    let color = ''
    const least = 1.5 / scale
    for (let at = 0; at < nodeCount; at++) {
      const node = order[at]!
      const bits = look[node * 2]!
      if (bits & HIDDEN) continue
      const next = bits & SELECTED ? theme.accent : (theme.kinds[kindOf(bits)] ?? theme.border)
      if (next !== color) context.fillStyle = color = next
      context.globalAlpha = bits & FRAME ? 0.22 : 0.85
      const place = node * 4
      context.fillRect(
        box[place]!,
        box[place + 1]!,
        Math.max(box[place + 2]!, least),
        Math.max(box[place + 3]!, least)
      )
    }
  }

  private readonly onDown = (event: PointerEvent): void => {
    if (event.button) return
    event.preventDefault()
    this.element.setPointerCapture?.(event.pointerId)
    this.jump(event, true)
  }

  private readonly onMove = (event: PointerEvent): void => {
    if (event.buttons & 1) this.jump(event, false)
  }

  private jump(event: PointerEvent, isGliding: boolean): void {
    const rect = this.element.getBoundingClientRect()
    const { scene } = this.view
    const x = this.left + (event.clientX - rect.left) / this.scale - scene.width / scene.scale / 2
    const y = this.top + (event.clientY - rect.top) / this.scale - scene.height / scene.scale / 2
    if (isGliding) this.view.glideTo(x, y)
    else this.view.lookAt(x, y)
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.graph.unwatch(this.changes)
    this.element.remove()
  }
}
