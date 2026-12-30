import {
  COLLAPSED,
  FRAME,
  FRAME_HEADER,
  type Graph,
  isRight,
  leftPin,
  NONE,
  pinRow,
  PIN_TYPES,
  SELECTED,
  type Texts
} from './graph'
import { boundsOf, clamp, nodeAt, nodesIn, pinAt, rowAt, Visible, wireAt } from './geometry'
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

const enum Gesture {
  None,
  Pan,
  Press,
  Drag,
  Wire,
  Marquee,
  Pinch
}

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
  /** The other finger of a pinch. */
  #second = { id: NONE, x: 0, y: 0 }
  #spread = 0
  /** When the canvas has moved at the edge the last time. */
  #edgeTime = 0
  readonly #target = { x: 0, y: 0, scale: 1 }
  readonly #origin = { x: 0, y: 0, scale: 1 }
  /** When the camera started to glide to its target, or 0. */
  #glideStart = 0

  /** The nodes that are dragged, and where they were. */
  #moving = new Int32Array(64)
  #origins = new Float32Array(128)
  #movingCount = 0
  readonly #found = new Visible()
  readonly #resizes: ResizeObserver | undefined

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
    element.addEventListener('pointerdown', this.#onDown)
    element.addEventListener('pointermove', this.#onMove)
    element.addEventListener('pointerup', this.#onUp)
    element.addEventListener('pointercancel', this.#onCancel)
    element.addEventListener('pointerleave', this.#onLeave)
    element.addEventListener('wheel', this.#onWheel, { passive: false })
    element.addEventListener('gesturestart', this.#onTrackpad)
    element.addEventListener('gesturechange', this.#onTrackpad)
    element.addEventListener('dblclick', this.#onDoubleClick)
    element.addEventListener('contextmenu', this.#onMenu)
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
    if (this.#isDisposed || typeof matchMedia === 'undefined') return
    this.#densityQuery = matchMedia(`(resolution: ${devicePixelRatio}dppx)`)
    this.#densityQuery.addEventListener('change', this.#watchDensity)
    if (this.#density !== devicePixelRatio) this.measure()
  }

  readonly #onFonts = (): void => {
    this.#surface?.readFont?.()
    this.invalidate()
  }

  /** Has the GPU draw from now on, if there is one, or the DOM. Resolves to whether the GPU does. */
  async useGpu(isWanted = true): Promise<boolean> {
    this.#wantsGpu = isWanted
    if (isWanted === this.isGpu) return isWanted
    if (!isWanted) {
      if (this.#surface) this.#setSurface()
      return false
    }
    let surface: GpuSurface | null = null
    try {
      const made = createGpuSurface(this.graph, this.texts)
      surface = made instanceof Promise ? await made : made
      if (!surface) return false
      if (this.#isDisposed || !this.#wantsGpu || this.isGpu) {
        surface.dispose()
        return this.isGpu
      }
      this.#setSurface(surface)
    } catch (error) {
      console.warn('Catena is using the DOM.', error)
      if (surface && this.#surface === surface) this.#setSurface()
      return false
    }
    const startedAt = performance.now()
    surface.onLost = () => {
      this.#setSurface()
      if (performance.now() - startedAt > SHORTEST_LIFE_MS) void this.useGpu()
    }
    return true
  }

  #setSurface(surface: Surface = new DomSurface(this.graph, this.texts)): void {
    const old = this.#surface
    old?.dispose()
    this.#surface = surface
    this.element.append(surface.element)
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
    this.#drawNow()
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
    else this.#drawNow()
  }

  /** Draws in place of the frame that may be pending. */
  #drawNow(): void {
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
    this.host.drawn?.()
  }

  /** Lets go of what is no longer in the graph, which can change at any time. */
  #forget(): void {
    const { scene, graph } = this
    if (scene.selectedWire !== NONE && !graph.isWire(scene.selectedWire)) {
      scene.selectedWire = NONE
      this.host.selected?.()
    }
    if (scene.hoveredWire !== NONE && !graph.isWire(scene.hoveredWire)) scene.hoveredWire = NONE
    if (scene.hoveredNode !== NONE && !graph.isLive(scene.hoveredNode)) scene.hoveredNode = NONE
    if (scene.hoveredPin !== NONE && !graph.pinType(scene.hoveredPin)) scene.hoveredPin = NONE
    const { selectedRow, wirePin, movedWire } = scene
    if (selectedRow !== NONE) {
      const node = graph.nodeOfRow(selectedRow)
      const isThere = graph.isLive(node) && graph.indexOfRow(selectedRow) > 0
      if (!isThere || !graph.hasFlag(node, SELECTED)) scene.selectedRow = NONE
    }
    const isLost =
      (wirePin !== NONE && !graph.pinType(wirePin)) ||
      (movedWire !== NONE && !graph.isWire(movedWire))
    if (isLost) this.cancel()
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
    const isStill =
      typeof matchMedia === 'undefined' || matchMedia('(prefers-reduced-motion: reduce)').matches
    if (isStill || !this.scene.width) {
      this.lookAt(x, y, scale)
      return
    }
    const { scene } = this
    const origin = this.#origin
    const target = this.#target
    origin.x = scene.x
    origin.y = scene.y
    origin.scale = scene.scale
    target.x = x
    target.y = y
    target.scale = clamp(scale, SMALLEST_SCALE, LARGEST_SCALE)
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
    const { width, height } = scene
    const from = origin.x + width / origin.scale / 2
    const to = target.x + width / target.scale / 2
    const top = origin.y + height / origin.scale / 2
    const bottom = target.y + height / target.scale / 2
    scene.scale = scale
    scene.x = from + (to - from) * part - width / scale / 2
    scene.y = top + (bottom - top) * part - height / scale / 2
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
    // The largest of three: ignoring the corner if nothing gets there, or staying left of or above it.
    const { width: cornerWidth, height: cornerHeight } = this.corner
    const margin = Math.min(FIT_MARGIN, scene.height / 10)
    let best = { x: 0, y: 0, scale: 0 }
    for (let way = 0; way < 3; way++) {
      const width = scene.width - (way === 1 ? cornerWidth : 0)
      const height = scene.height - (way === 2 ? cornerHeight : 0)
      const scale = Math.max(
        SMALLEST_SCALE,
        Math.min((width - margin * 2) / (right - left), (height - margin * 2) / (bottom - top), 1)
      )
      if (scale <= best.scale) continue
      const x = (left + right - width / scale) / 2
      const y = (top + bottom - height / scale) / 2
      if (!way && cornerWidth) {
        const endX = x + scene.width / scale
        const endY = y + scene.height / scale
        const startX = endX - cornerWidth / scale
        const startY = endY - cornerHeight / scale
        if (nodesIn(graph, startX, startY, endX, endY, this.#found)) continue
      }
      best = { x, y, scale }
    }
    if (best.scale < smallest)
      best = { x: left - margin / smallest, y: top - margin / smallest, scale: smallest }
    if (isGliding) this.glideTo(best.x, best.y, best.scale)
    else this.lookAt(best.x, best.y, best.scale)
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
      this.host.selected?.()
      if (event.altKey) {
        if (graph.firstWire[hoveredPin] !== NONE) this.host.disconnectPin?.(hoveredPin)
        this.invalidate()
        return
      }
      this.#gesture = Gesture.Wire
      const wire = event.metaKey || event.ctrlKey ? graph.firstWire[hoveredPin]! : NONE
      const isMoved = wire !== NONE && !!this.host.moveWire
      // The other end stays where it is, and the wire hangs on the pointer.
      scene.wirePin = !isMoved
        ? hoveredPin
        : isRight(hoveredPin)
          ? graph.wireTo(wire)
          : graph.wireFrom(wire)
      scene.movedWire = isMoved ? wire : NONE
      scene.legalTypes = this.host.legalTypes(scene.wirePin)
      this.invalidate()
      return
    }
    if (hoveredNode !== NONE && this.#isHandle(hoveredNode)) {
      this.#gesture = Gesture.Press
      this.#pressed = hoveredNode
      const isSelected = graph.hasFlag(hoveredNode, SELECTED)
      if (event.shiftKey || event.metaKey || event.ctrlKey)
        graph.setFlag(hoveredNode, SELECTED, !isSelected)
      else if (!isSelected) {
        this.selectNone()
        graph.setFlag(hoveredNode, SELECTED, true)
      }
      graph.raise(hoveredNode)
      const row = rowAt(graph, hoveredNode, this.#placeY)
      if (row !== NONE && graph.indexOfRow(row)) scene.selectedRow = row
      this.host.selected?.()
      this.invalidate()
      return
    }
    if (hoveredWire !== NONE) {
      scene.selectedWire = hoveredWire
      this.selectNone()
      this.host.selected?.()
      this.invalidate()
      return
    }
    if (!event.shiftKey) this.selectNone()
    this.host.selected?.()
    this.#gesture = event.pointerType === 'touch' ? Gesture.Pan : Gesture.Marquee
    // With Shift, the rectangle adds to what was selected before.
    this.#collect(false)
    this.invalidate()
  }

  #startPinch(event: PointerEvent): void {
    if (this.#gesture !== Gesture.Pan) this.cancel()
    this.#gesture = Gesture.Pinch
    this.#second.id = event.pointerId
    this.#second.x = event.clientX - this.#bounds.left
    this.#second.y = event.clientY - this.#bounds.top
    this.#spread = 0
    this.element.setPointerCapture?.(event.pointerId)
  }

  #pinch(): void {
    const second = this.#second
    const spread = Math.hypot(second.x - this.#pointerX, second.y - this.#pointerY)
    const x = (second.x + this.#pointerX) / 2
    const y = (second.y + this.#pointerY) / 2
    if (this.#spread) {
      this.zoom(spread / this.#spread, this.#startX, this.#startY)
      this.pan(this.#startX - x, this.#startY - y)
    }
    this.#spread = spread
    this.#startX = x
    this.#startY = y
  }

  /** The inside of a frame belongs to the canvas, so that a selection can start there. */
  #isHandle(node: number): boolean {
    const { graph } = this
    if (!graph.hasFlag(node, FRAME) || graph.hasFlag(node, COLLAPSED)) return true
    return this.#placeY - graph.box[node * 4 + 1]! < FRAME_HEADER
  }

  readonly #onMove = (event: PointerEvent): void => {
    if (this.#gesture === Gesture.Pinch && event.pointerId === this.#second.id) {
      this.#second.x = event.clientX - this.#bounds.left
      this.#second.y = event.clientY - this.#bounds.top
      this.invalidate()
      return
    }
    if (this.#gesture !== Gesture.None && event.pointerId !== this.#pointer) return
    if (this.#gesture === Gesture.None && !this.#isInside) {
      this.#findBounds()
    }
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
      this.#gesture = Gesture.None
      this.#pointer = this.#second.id = NONE
      return
    }
    if (event.pointerId !== this.#pointer) return
    this.#follow(event)
    this.#track()
    const { scene, host } = this
    const gesture = this.#gesture
    this.#gesture = Gesture.None
    this.#pointer = NONE
    if (gesture === Gesture.Wire) {
      const { wirePin: pin, wireTarget: target, movedWire: wire } = scene
      scene.wirePin = scene.wireTarget = scene.movedWire = NONE
      if (target !== NONE) {
        const from = isRight(pin) ? pin : target
        const to = isRight(pin) ? target : pin
        if (wire === NONE) host.connect(from, to, event)
        else host.moveWire!(wire, from, to, event)
      } else if (this.#hasMoved && nodeAt(this.graph, scene.wireX, scene.wireY) === NONE) {
        if (wire === NONE) host.dropWire?.(pin, scene.wireX, scene.wireY, event)
        else host.disconnect?.(wire)
      }
    } else if (gesture === Gesture.Press) {
      // A click on one of several selected nodes, which could have been the start of a drag.
      if (!this.#hasMoved && !(event.shiftKey || event.metaKey || event.ctrlKey)) {
        this.selectNone()
        this.graph.setFlag(this.#pressed, SELECTED, true)
        host.selected?.()
      }
    } else if (gesture === Gesture.Drag)
      host.moved?.(this.#moving, this.#movingCount, scene.wireX, scene.wireY)
    else if (gesture === Gesture.Marquee) {
      scene.left = scene.right = 0
      host.selected?.()
    } else if (gesture === Gesture.Pan && event.button === 2 && !this.#hasMoved)
      // The menu waits until it is clear that the right button did not move the canvas.
      this.element.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: event.clientX,
          clientY: event.clientY,
          button: 2
        })
      )
    this.invalidate()
  }

  readonly #onCancel = (event: PointerEvent): void => {
    if (event.pointerId === this.#pointer) this.cancel()
  }

  /** Ends a gesture as if it had not happened. Returns false if there was none. */
  cancel(): boolean {
    const { scene, graph } = this
    const gesture = this.#gesture
    const moving = this.#moving
    const origins = this.#origins
    if (gesture === Gesture.None) return false
    if (gesture === Gesture.Drag)
      for (let at = 0; at < this.#movingCount; at++) {
        const node = moving[at]!
        if (graph.isLive(node)) graph.moveNode(node, origins[at * 2]!, origins[at * 2 + 1]!)
      }
    if (gesture === Gesture.Marquee) {
      this.#selectAgain()
      this.host.selected?.()
    }
    this.#gesture = Gesture.None
    this.#pointer = this.#second.id = NONE
    scene.wirePin = scene.wireTarget = scene.movedWire = NONE
    scene.left = scene.right = 0
    this.invalidate()
    return true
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
    if (node !== NONE && !this.#isHandle(node)) node = NONE
    this.host.open?.(node, node === NONE ? NONE : rowAt(graph, node, y), x, y)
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
    const x = this.#pointerX
    const y = this.#pointerY
    const beyond = (at: number, size: number) =>
      at < EDGE ? at - EDGE : at > size - EDGE ? at - size + EDGE : 0
    const dx = clamp(beyond(x, scene.width), -EDGE * 2, EDGE * 2)
    const dy = clamp(beyond(y, scene.height), -EDGE * 2, EDGE * 2)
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
    scene.hoveredPin = pinAt(graph, x, y, PIN_REACH / Math.max(scene.scale, 0.5), scene.visible)
    scene.hoveredNode =
      scene.hoveredPin === NONE
        ? nodeAt(graph, x, y, scene.visible)
        : graph.nodeOfRow(pinRow(scene.hoveredPin))
    const isOnCanvas =
      scene.hoveredPin === NONE &&
      (scene.hoveredNode === NONE || !this.#isHandle(scene.hoveredNode))
    scene.hoveredWire = isOnCanvas ? wireAt(scene, x, y, WIRE_REACH / scene.scale) : NONE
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
      // Only the node under the pointer snaps. The others keep their distance to it.
      for (let at = 0; at < this.#movingCount; at++) {
        if (moving[at] !== pressed) continue
        const x = origins[at * 2]!
        const y = origins[at * 2 + 1]!
        dx = Math.round((x + dx) / GRID_STEP) * GRID_STEP - x
        dy = Math.round((y + dy) / GRID_STEP) * GRID_STEP - y
        break
      }
    }
    for (let at = 0; at < this.#movingCount; at++)
      graph.moveNode(moving[at]!, origins[at * 2]! + dx, origins[at * 2 + 1]! + dy)
  }

  frameAt(x: number, y: number): number {
    const { order, frameCount, box } = this.graph
    for (let at = frameCount - 1; at >= 0; at--) {
      const place = order[at]! * 4
      const isInside =
        x >= box[place]! &&
        y >= box[place + 1]! &&
        x <= box[place]! + box[place + 2]! &&
        y <= box[place + 1]! + box[place + 3]!
      if (isInside) return order[at]!
    }
    return NONE
  }

  /** Finds what a wire would connect to: the pin at the pointer, or the first one of the node there. */
  #aim(x: number, y: number): void {
    const { scene, graph } = this
    scene.wireTarget = NONE
    if (
      this.#take(pinAt(graph, x, y, (PIN_REACH * 1.5) / Math.max(scene.scale, 0.5), scene.visible))
    )
      return
    const node = nodeAt(graph, x, y, scene.visible)
    if (node === NONE) return
    const side = isRight(scene.wirePin) ? 0 : 1
    const atPointer = rowAt(graph, node, y)
    if (atPointer !== NONE && this.#take(leftPin(atPointer) + side)) return
    const first = graph.firstRow[node]!
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      if (this.#take(leftPin(row) + side)) return
  }

  /** Has the wire end at a pin, if it may. */
  #take(pin: number): boolean {
    const isTaken = pin !== NONE && this.#isLegal(pin)
    if (isTaken) this.scene.wireTarget = pin
    return isTaken
  }

  #isLegal(pin: number): boolean {
    const { scene, graph, host } = this
    const type = graph.pinType(pin)
    if (!type || isRight(pin) === isRight(scene.wirePin) || type >= PIN_TYPES) return false
    if (!((scene.legalTypes >> type) & 1)) return false
    if (!host.canConnect) return true
    return isRight(pin) ? host.canConnect(pin, scene.wirePin) : host.canConnect(scene.wirePin, pin)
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
    scene.left = Math.min(startX, x)
    scene.right = Math.max(startX, x)
    scene.top = Math.min(startY, y)
    scene.bottom = Math.max(startY, y)
    const found = this.#found
    const count = nodesIn(graph, scene.left, scene.top, scene.right, scene.bottom, found)
    this.#selectAgain()
    for (let at = 0; at < count; at++) {
      const node = found.data[at]!
      const place = node * 4
      // A frame has to be inside as a whole, because its nodes are selected one by one.
      if (
        !graph.hasFlag(node, FRAME) ||
        (graph.box[place]! >= scene.left &&
          graph.box[place + 1]! >= scene.top &&
          graph.box[place]! + graph.box[place + 2]! <= scene.right &&
          graph.box[place + 1]! + graph.box[place + 3]! <= scene.bottom)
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
