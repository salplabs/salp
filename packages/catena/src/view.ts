import {
  COLLAPSED,
  FRAME,
  FRAME_HEADER,
  type Graph,
  isRight,
  leftPin,
  NONE,
  pinRow,
  SELECTED,
  type Texts
} from './graph'
import { boundsOf, clamp, nodeAt, nodesIn, rowAt, Visible, wireAt, wireReach } from './geometry'
import { DomSurface } from './dom/domSurface'
import { createGpuSurface, type GpuSurface } from './gpu/gpuSurface'
import { Scene, type Surface, type Theme } from './scene'

export const GRID_STEP = 20
const SMALLEST_SCALE = 0.05
const LARGEST_SCALE = 3
/** CSS pixels that the pointer may move during a click. */
const CLICK_REACH = 4
/** CSS pixels around a pin that belong to it. */
const PIN_REACH = 12
const WIRE_REACH = 6
/** The camera counts as still after this long. */
const REST_MS = 120
/** The canvas moves along when something is dragged this close to its edge, in CSS pixels. */
const EDGE = 28
/** Part of the way beyond the edge that the canvas moves in a millisecond. */
const EDGE_SPEED = 0.021
const GLIDE_MS = 160
/** CSS pixels around the nodes when all of them are shown. */
const FIT_MARGIN = 48
/**
 * A GPU that fails this soon is broken. One that was fine for longer, for example until the computer
 * slept, is used again.
 */
const SHORTEST_LIFE_MS = 10_000

/** What the owner of the graph decides. All positions are on the canvas. */
export interface Host {
  /**
   * Which types a pin can be wired to, one bit each. Wires can be pulled from both ends, and the
   * types are always those of the other side.
   */
  legalTypes(pin: number): number
  /** Whether two pins of legal types may be wired. */
  canConnect?(from: number, to: number): boolean
  /** `from` is on the right of a node and `to` on the left, whichever end was pulled. */
  connect(from: number, to: number, event: PointerEvent): void
  /** A wire was dropped on the canvas. */
  dropWire?(pin: number, x: number, y: number, event: PointerEvent): void
  /** Nodes were moved. The first `count` entries are the nodes. */
  moved?(nodes: Int32Array, count: number, x: number, y: number): void
  selected?(): void
  /** A double click, on a row unless that is {@link NONE}, or on nothing. */
  open?(node: number, row: number, x: number, y: number): void
  menu?(event: MouseEvent, node: number, pin: number, wire: number, x: number, y: number): void
  disconnect?(wire: number): void
  /** Alt and a click on a pin with wires. */
  disconnectPin?(pin: number): void
  /** One end of a wire was put on another pin. `from` and `to` are the pins it should have. */
  moveWire?(wire: number, from: number, to: number, event: PointerEvent): void
  /** The camera came to rest. */
  rested?(): void
  /** Runs after every frame, so it should do next to nothing. */
  drawn?(): void
}

/** What Safari and the Mac app send for two fingers on a trackpad, instead of a wheel with Ctrl. */
interface TrackpadEvent extends MouseEvent {
  /** How far apart the fingers are, compared to the start. */
  readonly scale: number
}

/** Where the camera is. */
type Place = Pick<Scene, 'x' | 'y' | 'scale'>

const enum Gesture {
  None,
  Pan,
  Press,
  Drag,
  Wire,
  Marquee,
  Pinch
}

/** Whether a click changes what is selected instead of starting over. */
const isAdding = (event: MouseEvent): boolean => event.shiftKey || event.metaKey || event.ctrlKey

/**
 * Shows a graph and lets the user edit it. Pointer events only write down where the pointer is; the
 * next frame does the work once, however many events arrived, and without making any garbage.
 */
export class GraphView {
  readonly element = document.createElement('div')
  readonly scene: Scene
  isReadonly = false
  isSnapping = true
  /** The size of something in the bottom right corner that should not cover what {@link fit} shows. */
  corner = { width: 0, height: 0 }
  /** Shows all nodes as soon as there are some and the view has a size. */
  shouldFit = false
  /** The smallest scale to start with. If not everything fits then, the view starts at the top left. */
  startScale = 0
  /** Made when there is something to show, so that the DOM does nothing if the GPU is ready by then. */
  #surface: Surface | undefined
  #wantsGpu = false
  #densityQuery: MediaQueryList | undefined
  #theme: Theme | undefined
  #density = devicePixelRatio || 1
  #frame = 0
  #restTimer: ReturnType<typeof setTimeout> | undefined
  #isDisposed = false

  #gesture = Gesture.None
  #pointer = NONE
  #pointerX = 0
  #pointerY = 0
  #startX = 0
  #startY = 0
  /** The same place on the canvas, which stays below the pointer whatever the camera does. */
  #originX = 0
  #originY = 0
  #isFree = false
  #hasMoved = false
  #isInside = false
  #pressed = NONE
  #bounds = { left: 0, top: 0 }
  #cursor = ''
  #hasSketch = false
  /** The last event of the other finger of a pinch. */
  #second: PointerEvent | undefined
  #spread = 0
  /** When the canvas has moved at the edge the last time. */
  #edgeTime = 0
  #target!: Place
  #origin!: Place
  /** When the camera started to glide to its target, or 0. */
  #glideStart = 0

  /** The nodes that are dragged, and where they were. */
  #moving = new Int32Array(64)
  #origins = new Float32Array(128)
  #movingCount = 0
  readonly #found = new Visible()
  readonly #resizes: ResizeObserver | undefined
  /** The selection rectangle or the new wire, which look the same with both renderers. */
  readonly #sketch: SVGPathElement

  constructor(
    readonly graph: Graph,
    private readonly texts: Texts,
    private readonly host: Host
  ) {
    this.scene = new Scene(graph)
    const { element } = this
    element.style.cssText =
      'position:relative;width:100%;height:100%;overflow:hidden;touch-action:none;user-select:none;outline:none'
    element.tabIndex = 0
    element.innerHTML =
      '<svg style="position:absolute;width:100%;height:100%;pointer-events:none"><path/></svg>'
    this.#sketch = element.querySelector('path')!
    for (const [type, run] of Object.entries({
      pointerdown: this.#onDown,
      pointermove: this.#onMove,
      pointerup: this.#onUp,
      pointercancel: this.#onCancel,
      pointerleave: this.#onLeave,
      wheel: this.#onWheel,
      gesturestart: this.#onTrackpad,
      gesturechange: this.#onTrackpad,
      dblclick: this.#onDoubleClick,
      contextmenu: this.#onMenu
    }))
      element.addEventListener(type, run as (event: Event) => void, { passive: false })
    if (typeof ResizeObserver !== 'undefined') {
      this.#resizes = new ResizeObserver(() => this.measure())
      this.#resizes.observe(element)
    }
    this.#watchDensity()
    document.fonts?.addEventListener('loadingdone', this.#onFonts)
  }

  /** The window moved to a display with other pixels, or the page was zoomed. */
  readonly #watchDensity = (): void => {
    this.#densityQuery?.removeEventListener('change', this.#watchDensity)
    if (this.#isDisposed) return
    this.#densityQuery = window.matchMedia?.(`(resolution: ${devicePixelRatio}dppx)`)
    this.#densityQuery?.addEventListener('change', this.#watchDensity)
    if (this.#density !== devicePixelRatio) this.measure()
  }

  readonly #onFonts = (): void => {
    this.#surface?.readFont?.()
    this.invalidate()
  }

  /** Has the GPU draw from now on, if there is one, or the DOM. Resolves to whether the GPU does. */
  async useGpu(isWanted = true): Promise<boolean> {
    this.#wantsGpu = isWanted
    if (!isWanted) {
      if (this.isGpu) this.#setSurface()
      return false
    }
    let surface: GpuSurface | null = null
    try {
      if (!this.isGpu) surface = await createGpuSurface(this.graph, this.texts)
      if (surface && (this.#isDisposed || !this.#wantsGpu || this.isGpu)) surface.dispose()
      else if (surface) {
        this.#setSurface(surface)
        const startedAt = performance.now()
        surface.onLost = () => {
          this.#setSurface()
          if (performance.now() - startedAt > SHORTEST_LIFE_MS) void this.useGpu()
        }
      }
    } catch (error) {
      console.warn('Catena is using the DOM.', error)
      if (surface && this.#surface === surface) this.#setSurface()
    }
    return this.isGpu
  }

  #setSurface(surface: Surface = new DomSurface(this.graph, this.texts)): void {
    const old = this.#surface
    old?.dispose()
    this.#surface = surface
    this.element.prepend(surface.element)
    if (this.#theme) surface.setTheme(this.#theme)
    this.scene.width = -1
    this.measure(!old)
  }

  get isGpu(): boolean {
    return !!this.#surface && !(this.#surface instanceof DomSurface)
  }

  setTheme(theme: Theme): void {
    this.#theme = theme
    if (!this.#surface) return this.invalidate()
    this.#surface.setTheme(theme)
    // In the next frame, a view transition would already fade to the old colors.
    this.#drawImmediately()
  }

  /** Reads the size of the element. Has to be called when the density of the screen changes. */
  measure(isFirst = !this.#surface): void {
    const { scene, element } = this
    const width = element.clientWidth
    const height = element.clientHeight
    const density = devicePixelRatio || 1
    if (width === scene.width && height === scene.height && density === this.#density) return
    scene.width = width
    scene.height = height
    this.#density = density
    this.#surface?.resize(width, height, density)
    // Nothing is on the screen yet, and whoever opened this has used up the current frame.
    if (isFirst) this.invalidate()
    // Resizing a canvas empties it, so waiting for the next frame would flicker.
    else this.#drawImmediately()
  }

  /** Draws in place of the frame that may be pending. */
  #drawImmediately(): void {
    cancelAnimationFrame(this.#frame)
    this.#frame = 0
    this.draw()
  }

  /** Draws in the next frame. Has to be called after changes to the graph. */
  readonly invalidate = (): void => {
    this.#isRepeat = false
    this.#request()
  }

  /** Whether nothing changed since the last frame, which only has to be drawn again. */
  #isRepeat = false
  #request(): void {
    if (!this.#frame && !this.#isDisposed) this.#frame = requestAnimationFrame(this.#onFrame)
  }

  readonly #onFrame = (): void => {
    this.#frame = 0
    this.draw(this.#isRepeat)
  }

  /** Does everything a frame does, now. */
  draw(isRepeat = false): void {
    if (!this.scene.width || !this.scene.height) return
    if (!this.#surface) this.#setSurface()
    if (this.shouldFit && this.graph.nodeCount) {
      this.shouldFit = false
      this.fit(false, false, this.startScale)
    }
    this.#glide()
    this.#forget()
    this.#track()
    const { scene } = this
    const gesture = this.#gesture
    const isPanning = gesture === Gesture.Pan && this.#hasMoved
    const cursor = isPanning
      ? 'grabbing'
      : scene.hoveredPin !== NONE || gesture === Gesture.Wire
        ? 'crosshair'
        : ''
    if (cursor !== this.#cursor) this.element.style.cursor = this.#cursor = cursor
    if (this.#surface!.draw(scene, isRepeat) && !this.#frame) {
      this.#isRepeat = true
      this.#request()
    }
    this.#draft()
    this.host.drawn?.()
  }

  /** Draws what the pointer pulls. */
  #draft(): void {
    const { scene, graph } = this
    const { scale, left, top, right, bottom, wirePin, wireX, wireY } = scene
    const { accent, pins } = this.#theme ?? {}
    let path = right > left ? `M${left} ${top}H${right}V${bottom}H${left}Z` : ''
    let look = `${accent};fill:${accent};fill-opacity:.12`
    // They are the same without a wire, and while a pin is only pressed.
    if (wirePin !== scene.wireTarget) {
      const x0 = graph.pinX(wirePin)
      const y0 = graph.pinY(wirePin)
      // It leaves a pin at the left side to the left.
      const reach = wireReach(wireX - x0, wireY - y0) * (isRight(wirePin) ? 1 : -1)
      path = `M${x0} ${y0}C${x0 + reach} ${y0} ${wireX - reach} ${wireY} ${wireX} ${wireY}`
      look = `${pins?.[graph.pinType(wirePin)]};fill:none;stroke-width:2.5`
    }
    if (path || this.#hasSketch) {
      this.#sketch.setAttribute('d', path)
      this.#sketch.style.cssText = `transform:scale(${scale}) translate(${-scene.x}px,${-scene.y}px);vector-effect:non-scaling-stroke;stroke:${look}`
    }
    this.#hasSketch = !!path
  }

  /** Lets go of what is no longer in the graph, which can change at any time. */
  #forget(): void {
    const { scene, graph } = this
    // What is nowhere counts as a wire, but not as a node or pin.
    if (!graph.isWire(scene.selectedWire)) {
      scene.selectedWire = NONE
      this.host.selected?.()
    }
    if (!graph.isWire(scene.hoveredWire)) scene.hoveredWire = NONE
    if (!graph.isLive(scene.hoveredNode)) scene.hoveredNode = NONE
    if (!graph.pinType(scene.hoveredPin)) scene.hoveredPin = NONE
    const { selectedRow, wirePin, movedWire } = scene
    if (!graph.indexOfRow(selectedRow) || !graph.hasFlag(graph.nodeOfRow(selectedRow), SELECTED))
      scene.selectedRow = NONE
    if ((wirePin !== NONE && !graph.pinType(wirePin)) || !graph.isWire(movedWire)) this.cancel()
    if (this.#gesture !== Gesture.Drag) return
    for (let at = 0; at < this.#movingCount; at++)
      if (!graph.isLive(this.#moving[at]!)) {
        this.cancel()
        break
      }
  }

  // Camera

  #move(): void {
    const { scene } = this
    scene.isMoving = true
    clearTimeout(this.#restTimer)
    this.#restTimer = setTimeout(this.#onRest, REST_MS)
    this.invalidate()
  }

  readonly #onRest = (): void => {
    this.scene.isMoving = false
    this.invalidate()
    this.host.rested?.()
  }

  /** Moves the camera there over a few frames, so that nobody loses track of where they are. */
  glideTo(x: number, y: number, scale = this.scene.scale): void {
    const isStill = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true
    if (isStill || !this.scene.width) {
      this.lookAt(x, y, scale)
      return
    }
    this.#origin = { x: this.scene.x, y: this.scene.y, scale: this.scene.scale }
    this.#target = { x, y, scale: clamp(scale, SMALLEST_SCALE, LARGEST_SCALE) }
    this.#glideStart = performance.now()
    this.#move()
  }

  #glide(): void {
    if (!this.#glideStart) return
    const { scene } = this
    const origin = this.#origin
    const target = this.#target
    const time = Math.min((performance.now() - this.#glideStart) / GLIDE_MS, 1)
    const part = 1 - (1 - time) ** 3
    const scale = origin.scale * (target.scale / origin.scale) ** part
    // The middle of the view moves evenly, whatever the scale does meanwhile.
    const between = (from: number, to: number, size: number) => {
      const start = from + size / origin.scale / 2
      return start + (to + size / target.scale / 2 - start) * part - size / scale / 2
    }
    scene.scale = scale
    scene.x = between(origin.x, target.x, scene.width)
    scene.y = between(origin.y, target.y, scene.height)
    if (time === 1) this.#glideStart = 0
    this.#move()
  }

  lookAt(x: number, y: number, scale = this.scene.scale): void {
    const { scene } = this
    this.#glideStart = 0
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
          this.#found
        )
      if (isCovered) continue
      x = startX
      y = startY
      scale = next
    }
    if (scale < smallest) {
      scale = smallest
      x = left - margin / scale
      y = top - margin / scale
    }
    if (isGliding) this.glideTo(x, y, scale)
    else this.lookAt(x, y, scale)
  }

  // Pointer

  readonly #onDown = (event: PointerEvent): void => {
    if (this.#gesture !== Gesture.None) {
      if (event.pointerType === 'touch') this.#startPinch(event)
      return
    }
    const { element, scene, graph } = this
    this.#glideStart = 0
    this.#findBounds()
    element.focus({ preventScroll: true })
    this.#follow(event)
    this.#startX = this.#pointerX
    this.#startY = this.#pointerY
    this.#originX = this.#placeX
    this.#originY = this.#placeY
    this.#hasMoved = false
    this.#pointer = event.pointerId
    element.setPointerCapture?.(event.pointerId)
    this.#hover()
    if (event.button === 1 || event.button === 2) {
      this.#gesture = Gesture.Pan
      return
    }
    if (event.button) return
    const { hoveredPin, hoveredNode, hoveredWire } = scene
    scene.selectedWire = scene.selectedRow = NONE
    if (hoveredPin !== NONE && !this.isReadonly) {
      const wire = graph.firstWire[hoveredPin]!
      if (event.altKey) {
        if (wire !== NONE) this.host.disconnectPin?.(hoveredPin)
      } else {
        this.#gesture = Gesture.Wire
        scene.wirePin = hoveredPin
        if ((event.metaKey || event.ctrlKey) && wire !== NONE && this.host.moveWire) {
          // The other end stays where it is, and the wire hangs on the pointer.
          scene.wirePin = isRight(hoveredPin) ? graph.wireTo(wire) : graph.wireFrom(wire)
          scene.movedWire = wire
        }
        // Until the pointer moves, it ends where it was pressed.
        this.#snap(hoveredPin)
        scene.legalTypes = this.host.legalTypes(scene.wirePin)
      }
    } else if (!this.#isCanvas(hoveredNode)) {
      this.#gesture = Gesture.Press
      this.#pressed = hoveredNode
      const isSelected = graph.hasFlag(hoveredNode, SELECTED)
      if (isAdding(event)) graph.setFlag(hoveredNode, SELECTED, !isSelected)
      else if (!isSelected) this.#selectOnly(hoveredNode)
      graph.raise(hoveredNode)
      const row = rowAt(graph, hoveredNode, this.#placeY)
      if (row !== NONE && graph.indexOfRow(row)) scene.selectedRow = row
    } else {
      scene.selectedWire = hoveredWire
      if (hoveredWire !== NONE || !event.shiftKey) this.selectNone()
      if (hoveredWire === NONE) {
        this.#gesture = event.pointerType === 'touch' ? Gesture.Pan : Gesture.Marquee
        // With Shift, the rectangle adds to what was selected before.
        this.#collect(false)
      }
    }
    this.host.selected?.()
    this.invalidate()
  }

  #selectOnly(node: number): void {
    this.selectNone()
    this.graph.setFlag(node, SELECTED, true)
  }

  #startPinch(event: PointerEvent): void {
    if (this.#gesture !== Gesture.Pan) this.cancel()
    this.#gesture = Gesture.Pinch
    this.#second = event
    this.#spread = 0
    this.element.setPointerCapture?.(event.pointerId)
  }

  #pinch(): void {
    const secondX = this.#second!.clientX - this.#bounds.left
    const secondY = this.#second!.clientY - this.#bounds.top
    const spread = Math.hypot(secondX - this.#pointerX, secondY - this.#pointerY)
    const x = (secondX + this.#pointerX) / 2
    const y = (secondY + this.#pointerY) / 2
    if (this.#spread) {
      this.zoom(spread / this.#spread, this.#startX, this.#startY)
      this.pan(this.#startX - x, this.#startY - y)
    }
    this.#spread = spread
    this.#startX = x
    this.#startY = y
  }

  /** The inside of a frame belongs to the canvas, for selections that start and wires that end there. */
  #isCanvas(node: number): boolean {
    const { graph } = this
    return (
      node === NONE ||
      (graph.hasFlag(node, FRAME) &&
        !graph.hasFlag(node, COLLAPSED) &&
        this.#placeY - graph.box[node * 4 + 1]! >= FRAME_HEADER)
    )
  }

  readonly #onMove = (event: PointerEvent): void => {
    if (this.#gesture === Gesture.Pinch && event.pointerId === this.#second?.pointerId) {
      this.#second = event
      this.invalidate()
      return
    }
    if (this.#gesture !== Gesture.None && event.pointerId !== this.#pointer) return
    if (this.#gesture === Gesture.None && !this.#isInside) this.#findBounds()
    this.#isInside = true
    this.#follow(event)
    this.invalidate()
  }

  /** Where the view is on the page, which only a gesture or a new pointer needs to know. */
  #findBounds(): void {
    this.#bounds = this.element.getBoundingClientRect()
  }

  /** Where the pointer is on the canvas. */
  get #placeX(): number {
    return this.scene.x + this.#pointerX / this.scene.scale
  }

  get #placeY(): number {
    return this.scene.y + this.#pointerY / this.scene.scale
  }

  #follow(event: MouseEvent): void {
    this.#pointerX = event.clientX - this.#bounds.left
    this.#pointerY = event.clientY - this.#bounds.top
    this.#isFree = event.altKey
  }

  readonly #onLeave = (): void => {
    if (this.#gesture !== Gesture.None) return
    this.#isInside = false
    const { scene } = this
    scene.hoveredNode = scene.hoveredPin = scene.hoveredWire = NONE
    this.invalidate()
  }

  readonly #onUp = (event: PointerEvent): void => {
    if (this.#gesture === Gesture.Pinch) {
      this.#endGesture()
      return
    }
    if (event.pointerId !== this.#pointer) return
    this.#follow(event)
    this.#track()
    const { scene, host } = this
    const { wirePin: pin, wireTarget: target, movedWire: wire } = scene
    const gesture = this.#endGesture()
    if (gesture === Gesture.Wire && this.#hasMoved) {
      if (target !== NONE) {
        const from = isRight(pin) ? pin : target
        const to = isRight(pin) ? target : pin
        if (wire === NONE) host.connect(from, to, event)
        else host.moveWire!(wire, from, to, event)
      } else if (this.#isCanvas(nodeAt(this.graph, scene.wireX, scene.wireY))) {
        if (wire === NONE) host.dropWire?.(pin, scene.wireX, scene.wireY, event)
        else host.disconnect?.(wire)
      }
    } else if (gesture === Gesture.Press) {
      // A click on one of several selected nodes, which could have been the start of a drag.
      if (!this.#hasMoved && !isAdding(event)) {
        this.#selectOnly(this.#pressed)
        host.selected?.()
      }
    } else if (gesture === Gesture.Drag)
      host.moved?.(this.#moving, this.#movingCount, scene.wireX, scene.wireY)
    else if (gesture === Gesture.Marquee) host.selected?.()
    else if (gesture === Gesture.Pan && event.button === 2 && !this.#hasMoved)
      // The menu waits until it is clear that the right button did not move the canvas.
      this.element.dispatchEvent(new MouseEvent('contextmenu', event))
  }

  /** Returns which one it was. */
  #endGesture(): Gesture {
    const { scene } = this
    const gesture = this.#gesture
    this.#gesture = Gesture.None
    this.#pointer = NONE
    scene.wirePin = scene.wireTarget = scene.movedWire = NONE
    scene.left = scene.right = 0
    this.invalidate()
    return gesture
  }

  readonly #onCancel = (event: PointerEvent): void => {
    if (event.pointerId === this.#pointer) this.cancel()
  }

  /** Ends a gesture as if it had not happened. Returns false if there was none. */
  cancel(): boolean {
    const { graph } = this
    const moving = this.#moving
    const origins = this.#origins
    const gesture = this.#endGesture()
    if (gesture === Gesture.Drag)
      for (let at = 0; at < this.#movingCount; at++) {
        const node = moving[at]!
        if (graph.isLive(node)) graph.moveNode(node, origins[at * 2]!, origins[at * 2 + 1]!)
      }
    if (gesture === Gesture.Marquee) {
      this.#selectAgain()
      this.host.selected?.()
    }
    return gesture !== Gesture.None
  }

  readonly #onWheel = (event: WheelEvent): void => {
    event.preventDefault()
    const unit = event.deltaMode ? 16 : 1
    if (event.ctrlKey || event.metaKey) {
      const step = clamp(event.deltaY * unit, -60, 60)
      this.#zoomAt(event, Math.exp(-step * 0.01))
    } else if (event.shiftKey && !event.deltaX) this.pan(event.deltaY * unit, 0)
    else this.pan(event.deltaX * unit, event.deltaY * unit)
  }

  /**
   * Safari has events of its own for two fingers on a trackpad, and so has the desktop app on a Mac.
   * All others send a wheel with the Ctrl key.
   */
  readonly #onTrackpad = (event: Event): void => {
    event.preventDefault()
    const { type, scale } = event as TrackpadEvent
    // On a phone, the same events come along with the fingers, which zoom already.
    if (this.#gesture === Gesture.Pinch) return
    if (type === 'gesturechange') this.#zoomAt(event as TrackpadEvent, scale / this.#spread)
    this.#spread = scale
  }

  #zoomAt(event: MouseEvent, factor: number): void {
    this.#findBounds()
    this.#follow(event)
    this.zoom(factor, this.#pointerX, this.#pointerY)
  }

  readonly #onDoubleClick = (event: MouseEvent): void => {
    const { graph } = this
    this.#follow(event)
    const x = this.#placeX
    const y = this.#placeY
    let node = nodeAt(graph, x, y)
    if (this.#isCanvas(node)) node = NONE
    this.host.open?.(node, rowAt(graph, node, y), x, y)
  }

  readonly #onMenu = (event: MouseEvent): void => {
    if (event.isTrusted && event.button === 2) {
      // The browser asks when the button goes down, or after it moved the canvas.
      event.preventDefault()
      event.stopPropagation()
      return
    }
    this.#findBounds()
    this.#follow(event)
    this.#hover()
    this.invalidate()
    const x = this.#placeX
    const y = this.#placeY
    const { hoveredNode, hoveredPin, hoveredWire } = this.scene
    this.host.menu?.(event, hoveredNode, hoveredPin, hoveredWire, x, y)
  }

  // What a frame does with the pointer

  #track(): void {
    const { scene } = this
    const gesture = this.#gesture
    if (gesture === Gesture.None) {
      if (this.#isInside && !scene.isMoving) this.#hover()
      return
    }
    if (gesture === Gesture.Pinch) {
      this.#pinch()
      return
    }
    const dx = this.#pointerX - this.#startX
    const dy = this.#pointerY - this.#startY
    if (!this.#hasMoved) {
      if (dx * dx + dy * dy < CLICK_REACH * CLICK_REACH) return
      this.#hasMoved = true
    }
    if (gesture === Gesture.Pan) {
      const { scale } = scene
      this.lookAt(this.#originX - this.#pointerX / scale, this.#originY - this.#pointerY / scale)
      return
    }
    this.#followEdge()
    const x = this.#placeX
    const y = this.#placeY
    scene.wireX = x
    scene.wireY = y
    if (gesture === Gesture.Press) {
      if (this.isReadonly) return
      this.#gesture = Gesture.Drag
      this.#collect(true)
    }
    if (this.#gesture === Gesture.Drag) this.#drag(x - this.#originX, y - this.#originY)
    else if (gesture === Gesture.Wire) this.#aim(x, y)
    else if (gesture === Gesture.Marquee) this.#select(x, y)
  }

  /** Moves the canvas while something is dragged at the edge of the view, faster further out. */
  #followEdge(): void {
    const { scene } = this
    const beyond = (at: number, size: number) =>
      clamp(at < EDGE ? at - EDGE : Math.max(at - size + EDGE, 0), -EDGE * 2, EDGE * 2)
    const dx = beyond(this.#pointerX, scene.width)
    const dy = beyond(this.#pointerY, scene.height)
    if (!dx && !dy) return
    // The same speed on every screen, and no jump after a while without a frame.
    const now = performance.now()
    const step = Math.min(now - this.#edgeTime, 32) * EDGE_SPEED
    this.#edgeTime = now
    this.pan(dx * step, dy * step)
  }

  #hover(): void {
    const { scene, graph } = this
    const x = this.#placeX
    const y = this.#placeY
    const pin = nodeAt(graph, x, y, scene.visible, PIN_REACH / Math.max(scene.scale, 0.5))
    const node = pin === NONE ? nodeAt(graph, x, y, scene.visible) : graph.nodeOfRow(pinRow(pin))
    scene.hoveredPin = pin
    scene.hoveredNode = node
    scene.hoveredWire =
      pin === NONE && this.#isCanvas(node) ? wireAt(scene, x, y, WIRE_REACH / scene.scale) : NONE
  }

  /** Collects the selected nodes, and what is in the selected frames if it comes along. */
  #collect(withContents: boolean): void {
    const { graph } = this
    const { order, nodeCount, box } = graph
    if (this.#moving.length < nodeCount) {
      this.#moving = new Int32Array(order.length)
      this.#origins = new Float32Array(order.length * 2)
    }
    let count = 0
    for (let at = 0; at < nodeCount; at++) {
      const node = order[at]!
      let owner = node
      while (owner !== NONE && !graph.hasFlag(owner, SELECTED))
        owner = withContents ? graph.parent[owner]! : NONE
      if (owner === NONE) continue
      this.#moving[count] = node
      this.#origins[count * 2] = box[node * 4]!
      this.#origins[count * 2 + 1] = box[node * 4 + 1]!
      count++
    }
    this.#movingCount = count
  }

  #drag(dx: number, dy: number): void {
    const { graph, scene } = this
    const moving = this.#moving
    const origins = this.#origins
    const pressed = this.#pressed
    if (graph.parent[pressed] !== NONE && !graph.hasFlag(graph.parent[pressed]!, SELECTED)) {
      // It leaves its frame, and the one below the pointer is where it would go.
      scene.hoveredNode = this.frameAt(scene.wireX, scene.wireY)
    } else if (this.isSnapping !== this.#isFree) {
      // Only the node under the pointer snaps. The others keep their distance to it. Shift can
      // have taken it out of the selection, and then the first of them snaps.
      const at = Math.max(moving.subarray(0, this.#movingCount).indexOf(pressed), 0) * 2
      dx = Math.round((origins[at]! + dx) / GRID_STEP) * GRID_STEP - origins[at]!
      dy = Math.round((origins[at + 1]! + dy) / GRID_STEP) * GRID_STEP - origins[at + 1]!
    }
    for (let at = 0; at < this.#movingCount; at++)
      graph.moveNode(moving[at]!, origins[at * 2]! + dx, origins[at * 2 + 1]! + dy)
  }

  frameAt(x: number, y: number): number {
    const { graph } = this
    const found = this.#found
    for (let at = nodesIn(graph, x, y, x, y, found) - 1; at >= 0; at--)
      if (graph.hasFlag(found.data[at]!, FRAME)) return found.data[at]!
    return NONE
  }

  /**
   * Finds what a wire would connect to: the pin at the pointer, or the first one of the node there.
   * The wire only snaps to the first kind. Otherwise it would jump on its way over other nodes.
   */
  #aim(x: number, y: number): void {
    const { scene, graph } = this
    scene.wireTarget = scene.hoveredNode = NONE
    const pin = nodeAt(graph, x, y, scene.visible, (PIN_REACH * 1.5) / Math.max(scene.scale, 0.5))
    if (this.#take(pin)) return this.#snap(pin)
    const node = nodeAt(graph, x, y, scene.visible)
    // A wire that leaves its own frame passes the inside of it.
    if (node === NONE || node === graph.parent[graph.nodeOfRow(pinRow(scene.wirePin))]) return
    const side = +!isRight(scene.wirePin)
    if (this.#take(leftPin(rowAt(graph, node, y)) + side)) return
    const first = graph.firstRow[node]!
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      if (this.#take(leftPin(row) + side)) return
  }

  /** Moves the loose end of the wire to a pin. */
  #snap(pin: number): void {
    const { scene, graph } = this
    scene.wireTarget = pin
    scene.wireX = graph.pinX(pin)
    scene.wireY = graph.pinY(pin)
  }

  /** Has the wire end at a pin, if it may. */
  #take(pin: number): boolean {
    const { scene, graph, host } = this
    const { wirePin } = scene
    const isOut = isRight(pin)
    if (
      isOut === isRight(wirePin) ||
      // Without a pin, the type is 0, which is never legal.
      !((scene.legalTypes >> graph.pinType(pin)) & 1) ||
      host.canConnect?.(isOut ? pin : wirePin, isOut ? wirePin : pin) === false
    )
      return false
    scene.wireTarget = pin
    scene.hoveredNode = graph.nodeOfRow(pinRow(pin))
    return true
  }

  /** Selects what was selected before the rectangle, and nothing else. */
  #selectAgain(): void {
    const { graph } = this
    const moving = this.#moving
    this.selectNone()
    for (let at = 0; at < this.#movingCount; at++)
      if (graph.isLive(moving[at]!)) graph.setFlag(moving[at]!, SELECTED, true)
  }

  #select(x: number, y: number): void {
    const { scene, graph } = this
    const startX = this.#originX
    const startY = this.#originY
    const left = (scene.left = Math.min(startX, x))
    const right = (scene.right = Math.max(startX, x))
    const top = (scene.top = Math.min(startY, y))
    const bottom = (scene.bottom = Math.max(startY, y))
    const count = nodesIn(graph, left, top, right, bottom, this.#found)
    const { data } = this.#found
    const { box } = graph
    this.#selectAgain()
    for (let at = 0; at < count; at++) {
      const node = data[at]!
      const place = node * 4
      // A frame has to be inside as a whole, because its nodes are selected one by one.
      if (
        !graph.hasFlag(node, FRAME) ||
        (box[place]! >= left &&
          box[place + 1]! >= top &&
          box[place]! + box[place + 2]! <= right &&
          box[place + 1]! + box[place + 3]! <= bottom)
      )
        graph.setFlag(node, SELECTED, true)
    }
  }

  /** Where the pointer is on the canvas, or the middle of the view if it is elsewhere. */
  get pointerPlace(): { x: number; y: number } {
    const { scene } = this
    if (this.#isInside) return { x: this.#placeX, y: this.#placeY }
    const { x, y, width, height, scale } = scene
    return { x: x + width / 2 / scale, y: y + height / 2 / scale }
  }

  selectNone(): void {
    const { graph } = this
    for (let at = 0; at < graph.nodeCount; at++) graph.setFlag(graph.order[at]!, SELECTED, false)
  }

  dispose(): void {
    this.#isDisposed = true
    cancelAnimationFrame(this.#frame)
    clearTimeout(this.#restTimer)
    this.#resizes?.disconnect()
    this.#watchDensity()
    document.fonts?.removeEventListener('loadingdone', this.#onFonts)
    this.#surface?.dispose()
    this.element.remove()
  }
}
