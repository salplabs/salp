import {
  COLLAPSED,
  FRAME,
  FRAME_HEADER,
  type Graph,
  HIDDEN,
  isRight,
  leftPin,
  NONE,
  pinRow,
  PIN_TYPES,
  SELECTED
} from './graph'
import { nodeAt, nodesIn, pinAt, rowAt, wireAt } from './geometry'
import { DomSurface } from './dom/domSurface'
import { createGpuSurface } from './gpu/gpuSurface'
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
  /** The camera came to rest. */
  rested?(): void
}

const enum Gesture {
  None,
  Pan,
  Press,
  Drag,
  Wire,
  Marquee
}

/**
 * Shows a graph and lets the user edit it. Pointer events only write down where the pointer is; the
 * next frame does the work once, however many events arrived, and without making any garbage.
 */
export class GraphView {
  readonly element = document.createElement('div')
  readonly scene: Scene
  isReadonly = false
  private surface: Surface
  private theme: Theme | undefined
  private density = 1
  private frame = 0
  private restTimer: ReturnType<typeof setTimeout> | undefined
  private isDisposed = false

  private gesture = Gesture.None
  private pointer = NONE
  private pointerX = 0
  private pointerY = 0
  private startX = 0
  private startY = 0
  private startSceneX = 0
  private startSceneY = 0
  private isFree = false
  private hasMoved = false
  private isInside = false
  private pressed = NONE
  private bounds = { left: 0, top: 0 }

  /** The nodes that are dragged, and where they were. */
  private moving = new Int32Array(64)
  private origins = new Float32Array(128)
  private movingCount = 0
  private found = new Int32Array(64)
  private readonly resizes: ResizeObserver | undefined

  constructor(
    readonly graph: Graph,
    private readonly host: Host
  ) {
    this.scene = new Scene(graph)
    this.surface = new DomSurface(graph)
    const { element } = this
    element.style.cssText =
      'position:relative;width:100%;height:100%;overflow:hidden;touch-action:none;user-select:none;outline:none'
    element.tabIndex = 0
    element.append(this.surface.element)
    element.addEventListener('pointerdown', this.onDown)
    element.addEventListener('pointermove', this.onMove)
    element.addEventListener('pointerup', this.onUp)
    element.addEventListener('pointercancel', this.onCancel)
    element.addEventListener('pointerleave', this.onLeave)
    element.addEventListener('wheel', this.onWheel, { passive: false })
    element.addEventListener('dblclick', this.onDoubleClick)
    element.addEventListener('contextmenu', this.onMenu)
    if (typeof ResizeObserver !== 'undefined') {
      this.resizes = new ResizeObserver(() => this.measure())
      this.resizes.observe(element)
    }
  }

  /** Has the GPU draw from now on, if there is one. */
  async useGpu(): Promise<boolean> {
    const surface = await createGpuSurface(this.graph)
    if (!surface) return false
    if (this.isDisposed) {
      surface.dispose()
      return false
    }
    this.setSurface(surface)
    void surface.lost.then(() => {
      if (this.surface === surface && !this.isDisposed) this.setSurface(new DomSurface(this.graph))
    })
    return true
  }

  private setSurface(surface: Surface): void {
    this.surface.dispose()
    this.surface = surface
    this.element.append(surface.element)
    if (this.theme) surface.setTheme(this.theme)
    this.measure()
  }

  get isGpu(): boolean {
    return !(this.surface instanceof DomSurface)
  }

  setTheme(theme: Theme): void {
    this.theme = theme
    this.surface.setTheme(theme)
    this.invalidate()
  }

  /** Reads the size of the element. Has to be called when the density of the screen changes. */
  measure(): void {
    const { scene, element } = this
    scene.width = element.clientWidth
    scene.height = element.clientHeight
    this.density = devicePixelRatio || 1
    this.surface.resize(scene.width, scene.height, this.density)
    // Resizing a canvas empties it, so waiting for the next frame would flicker.
    this.draw()
  }

  /** Draws in the next frame. Has to be called after changes to the graph. */
  readonly invalidate = (): void => {
    if (!this.frame && !this.isDisposed) this.frame = requestAnimationFrame(this.onFrame)
  }

  private readonly onFrame = (): void => {
    this.frame = 0
    this.draw()
  }

  /** Does everything a frame does, now. */
  draw(): void {
    if (!this.scene.width || !this.scene.height) return
    this.track()
    if (this.surface.draw(this.scene)) this.invalidate()
  }

  // Camera

  private move(): void {
    const { scene } = this
    scene.isMoving = true
    clearTimeout(this.restTimer)
    this.restTimer = setTimeout(this.onRest, REST_MS)
    this.invalidate()
  }

  private readonly onRest = (): void => {
    this.scene.isMoving = false
    this.invalidate()
    this.host.rested?.()
  }

  lookAt(x: number, y: number, scale = this.scene.scale): void {
    const { scene } = this
    scene.scale = Math.min(Math.max(scale, SMALLEST_SCALE), LARGEST_SCALE)
    scene.x = x
    scene.y = y
    this.move()
  }

  pan(dx: number, dy: number): void {
    const { scene } = this
    scene.x += dx / scene.scale
    scene.y += dy / scene.scale
    this.move()
  }

  /** Keeps the point at `x` and `y`, in CSS pixels of the view, where it is. */
  zoom(factor: number, x: number, y: number): void {
    const { scene } = this
    const scale = Math.min(Math.max(scene.scale * factor, SMALLEST_SCALE), LARGEST_SCALE)
    scene.x += x / scene.scale - x / scale
    scene.y += y / scene.scale - y / scale
    scene.scale = scale
    this.move()
  }

  /** Shows all nodes, or those that are selected. */
  fit(onlySelected = false): void {
    const { graph, scene } = this
    let left = Infinity
    let top = Infinity
    let right = -Infinity
    let bottom = -Infinity
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = graph.order[at]!
      if (graph.hasFlag(node, HIDDEN) || (onlySelected && !graph.hasFlag(node, SELECTED))) continue
      const place = node * 4
      left = Math.min(left, graph.box[place]!)
      top = Math.min(top, graph.box[place + 1]!)
      right = Math.max(right, graph.box[place]! + graph.box[place + 2]!)
      bottom = Math.max(bottom, graph.box[place + 1]! + graph.box[place + 3]!)
    }
    if (left > right) return
    const margin = 48
    const scale = Math.min(
      (scene.width - margin * 2) / (right - left),
      (scene.height - margin * 2) / (bottom - top),
      1
    )
    const used = Math.max(scale, SMALLEST_SCALE)
    this.lookAt(
      (left + right - scene.width / used) / 2,
      (top + bottom - scene.height / used) / 2,
      used
    )
  }

  // Pointer

  private readonly onDown = (event: PointerEvent): void => {
    if (this.gesture !== Gesture.None) return
    const { element, scene, graph } = this
    const rect = element.getBoundingClientRect()
    this.bounds.left = rect.left
    this.bounds.top = rect.top
    element.focus({ preventScroll: true })
    this.follow(event)
    this.startX = this.pointerX
    this.startY = this.pointerY
    this.startSceneX = scene.x
    this.startSceneY = scene.y
    this.hasMoved = false
    this.pointer = event.pointerId
    element.setPointerCapture?.(event.pointerId)
    this.hover()
    if (event.button === 1 || event.button === 2) {
      this.gesture = Gesture.Pan
      return
    }
    if (event.button) return
    const { hoveredPin, hoveredNode, hoveredWire } = scene
    scene.selectedWire = NONE
    if (hoveredPin !== NONE && !this.isReadonly) {
      if (event.altKey) {
        while (graph.firstWire[hoveredPin] !== NONE && this.host.disconnect) {
          const wire = graph.firstWire[hoveredPin]!
          this.host.disconnect(wire)
          if (graph.firstWire[hoveredPin] === wire) break
        }
        this.invalidate()
        return
      }
      this.gesture = Gesture.Wire
      scene.wirePin = hoveredPin
      scene.legalTypes = this.host.legalTypes(hoveredPin)
      this.invalidate()
      return
    }
    if (hoveredNode !== NONE && this.isHandle(hoveredNode)) {
      this.gesture = Gesture.Press
      this.pressed = hoveredNode
      const isSelected = graph.hasFlag(hoveredNode, SELECTED)
      if (event.shiftKey || event.metaKey || event.ctrlKey)
        graph.setFlag(hoveredNode, SELECTED, !isSelected)
      else if (!isSelected) {
        this.selectNone()
        graph.setFlag(hoveredNode, SELECTED, true)
      }
      graph.raise(hoveredNode)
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
    this.gesture = Gesture.Marquee
    this.invalidate()
  }

  /** The inside of a frame belongs to the canvas, so that a selection can start there. */
  private isHandle(node: number): boolean {
    const { graph, scene } = this
    if (!graph.hasFlag(node, FRAME) || graph.hasFlag(node, COLLAPSED)) return true
    return scene.y + this.pointerY / scene.scale - graph.box[node * 4 + 1]! < FRAME_HEADER
  }

  private readonly onMove = (event: PointerEvent): void => {
    if (this.gesture !== Gesture.None && event.pointerId !== this.pointer) return
    if (this.gesture === Gesture.None && !this.isInside) {
      const rect = this.element.getBoundingClientRect()
      this.bounds.left = rect.left
      this.bounds.top = rect.top
    }
    this.isInside = true
    this.follow(event)
    this.invalidate()
  }

  private follow(event: MouseEvent): void {
    this.pointerX = event.clientX - this.bounds.left
    this.pointerY = event.clientY - this.bounds.top
    this.isFree = event.altKey
  }

  private readonly onLeave = (): void => {
    if (this.gesture !== Gesture.None) return
    this.isInside = false
    const { scene } = this
    scene.hoveredNode = scene.hoveredPin = scene.hoveredWire = NONE
    this.invalidate()
  }

  private readonly onUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointer) return
    this.follow(event)
    this.track()
    const { gesture, scene, host } = this
    this.gesture = Gesture.None
    this.pointer = NONE
    if (gesture === Gesture.Wire) {
      const { wirePin: pin, wireTarget: target } = scene
      scene.wirePin = scene.wireTarget = NONE
      if (target !== NONE) {
        if (isRight(pin)) host.connect(pin, target, event)
        else host.connect(target, pin, event)
      } else if (this.hasMoved && nodeAt(this.graph, scene.wireX, scene.wireY) === NONE)
        host.dropWire?.(pin, scene.wireX, scene.wireY, event)
    } else if (gesture === Gesture.Press) {
      // A click on one of several selected nodes, which could have been the start of a drag.
      if (!this.hasMoved && !(event.shiftKey || event.metaKey || event.ctrlKey)) {
        this.selectNone()
        this.graph.setFlag(this.pressed, SELECTED, true)
        host.selected?.()
      }
    } else if (gesture === Gesture.Drag)
      host.moved?.(this.moving, this.movingCount, scene.wireX, scene.wireY)
    else if (gesture === Gesture.Marquee) {
      scene.left = scene.right = 0
      host.selected?.()
    }
    this.invalidate()
  }

  private readonly onCancel = (event: PointerEvent): void => {
    if (event.pointerId === this.pointer) this.cancel()
  }

  /** Ends a gesture as if it had not happened. Returns false if there was none. */
  cancel(): boolean {
    const { gesture, scene, graph, moving, origins } = this
    if (gesture === Gesture.None) return false
    if (gesture === Gesture.Drag)
      for (let at = 0; at < this.movingCount; at++)
        graph.moveNode(moving[at]!, origins[at * 2]!, origins[at * 2 + 1]!)
    this.gesture = Gesture.None
    this.pointer = NONE
    scene.wirePin = scene.wireTarget = NONE
    scene.left = scene.right = 0
    this.invalidate()
    return true
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault()
    const unit = event.deltaMode ? 16 : 1
    if (event.ctrlKey || event.metaKey) {
      const rect = this.element.getBoundingClientRect()
      const step = Math.min(Math.max(event.deltaY * unit, -60), 60)
      this.zoom(Math.exp(-step * 0.01), event.clientX - rect.left, event.clientY - rect.top)
    } else if (event.shiftKey && !event.deltaX) this.pan(event.deltaY * unit, 0)
    else this.pan(event.deltaX * unit, event.deltaY * unit)
  }

  private readonly onDoubleClick = (event: MouseEvent): void => {
    const { scene, graph } = this
    this.follow(event)
    const x = scene.x + this.pointerX / scene.scale
    const y = scene.y + this.pointerY / scene.scale
    let node = nodeAt(graph, x, y)
    if (node !== NONE && !this.isHandle(node)) node = NONE
    this.host.open?.(node, node === NONE ? NONE : rowAt(graph, node, y), x, y)
  }

  private readonly onMenu = (event: MouseEvent): void => {
    event.preventDefault()
    const { scene } = this
    // The right button also pans.
    if (this.hasMoved) return
    this.follow(event)
    this.hover()
    const x = scene.x + this.pointerX / scene.scale
    const y = scene.y + this.pointerY / scene.scale
    this.host.menu?.(event, scene.hoveredNode, scene.hoveredPin, scene.hoveredWire, x, y)
  }

  // What a frame does with the pointer

  private track(): void {
    const { scene, gesture } = this
    if (gesture === Gesture.None) {
      if (this.isInside && !scene.isMoving) this.hover()
      return
    }
    const dx = this.pointerX - this.startX
    const dy = this.pointerY - this.startY
    if (!this.hasMoved) {
      if (dx * dx + dy * dy < CLICK_REACH * CLICK_REACH) return
      this.hasMoved = true
    }
    if (gesture === Gesture.Pan) {
      scene.x = this.startSceneX - dx / scene.scale
      scene.y = this.startSceneY - dy / scene.scale
      return
    }
    const x = scene.x + this.pointerX / scene.scale
    const y = scene.y + this.pointerY / scene.scale
    scene.wireX = x
    scene.wireY = y
    if (gesture === Gesture.Press) {
      if (this.isReadonly) return
      this.gesture = Gesture.Drag
      this.collect()
    }
    if (this.gesture === Gesture.Drag) this.drag(dx / scene.scale, dy / scene.scale)
    else if (gesture === Gesture.Wire) this.aim(x, y)
    else if (gesture === Gesture.Marquee) this.select(x, y)
  }

  private hover(): void {
    const { scene, graph } = this
    const x = scene.x + this.pointerX / scene.scale
    const y = scene.y + this.pointerY / scene.scale
    scene.hoveredPin = pinAt(graph, x, y, PIN_REACH / Math.max(scene.scale, 0.5))
    scene.hoveredNode =
      scene.hoveredPin === NONE ? nodeAt(graph, x, y) : graph.nodeOfRow(pinRow(scene.hoveredPin))
    const isOnCanvas =
      scene.hoveredPin === NONE && (scene.hoveredNode === NONE || !this.isHandle(scene.hoveredNode))
    scene.hoveredWire = isOnCanvas ? wireAt(graph, x, y, WIRE_REACH / scene.scale) : NONE
  }

  /** Collects the selected nodes and everything in the selected frames. */
  private collect(): void {
    const { graph } = this
    const { order, nodeCount, box } = graph
    if (this.moving.length < nodeCount) {
      this.moving = new Int32Array(order.length)
      this.origins = new Float32Array(order.length * 2)
    }
    let count = 0
    for (let at = 0; at < nodeCount; at++) {
      const node = order[at]!
      let owner = node
      while (owner !== NONE && !graph.hasFlag(owner, SELECTED)) owner = graph.parent[owner]!
      if (owner === NONE) continue
      this.moving[count] = node
      this.origins[count * 2] = box[node * 4]!
      this.origins[count * 2 + 1] = box[node * 4 + 1]!
      count++
    }
    this.movingCount = count
  }

  private drag(dx: number, dy: number): void {
    const { graph, moving, origins, pressed } = this
    if (!this.isFree) {
      // Only the node under the pointer snaps. The others keep their distance to it.
      for (let at = 0; at < this.movingCount; at++) {
        if (moving[at] !== pressed) continue
        const x = origins[at * 2]!
        const y = origins[at * 2 + 1]!
        dx = Math.round((x + dx) / GRID_STEP) * GRID_STEP - x
        dy = Math.round((y + dy) / GRID_STEP) * GRID_STEP - y
        break
      }
    }
    for (let at = 0; at < this.movingCount; at++)
      graph.moveNode(moving[at]!, origins[at * 2]! + dx, origins[at * 2 + 1]! + dy)
  }

  /** Finds what a wire would connect to: the pin at the pointer, or the first one of the node there. */
  private aim(x: number, y: number): void {
    const { scene, graph } = this
    scene.wireTarget = NONE
    const near = pinAt(graph, x, y, (PIN_REACH * 1.5) / Math.max(scene.scale, 0.5))
    if (near !== NONE && this.isLegal(near)) {
      scene.wireTarget = near
      return
    }
    const node = nodeAt(graph, x, y)
    if (node === NONE) return
    const side = isRight(scene.wirePin) ? 0 : 1
    const atPointer = rowAt(graph, node, y)
    if (atPointer !== NONE && this.isLegal(leftPin(atPointer) + side)) {
      scene.wireTarget = leftPin(atPointer) + side
      return
    }
    const first = graph.firstRow[node]!
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      if (this.isLegal(leftPin(row) + side)) {
        scene.wireTarget = leftPin(row) + side
        return
      }
  }

  private isLegal(pin: number): boolean {
    const { scene, graph, host } = this
    const type = graph.pinType(pin)
    if (!type || isRight(pin) === isRight(scene.wirePin) || type >= PIN_TYPES) return false
    if (!((scene.legalTypes >> type) & 1)) return false
    if (!host.canConnect) return true
    return isRight(pin) ? host.canConnect(pin, scene.wirePin) : host.canConnect(scene.wirePin, pin)
  }

  private select(x: number, y: number): void {
    const { scene, graph } = this
    const startX = this.startSceneX + this.startX / scene.scale
    const startY = this.startSceneY + this.startY / scene.scale
    scene.left = Math.min(startX, x)
    scene.right = Math.max(startX, x)
    scene.top = Math.min(startY, y)
    scene.bottom = Math.max(startY, y)
    if (this.found.length < graph.nodeCount) this.found = new Int32Array(graph.order.length)
    const { found } = this
    const count = nodesIn(graph, scene.left, scene.top, scene.right, scene.bottom, found)
    this.selectNone()
    for (let at = 0; at < count; at++) {
      const node = found[at]!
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

  selectNone(): void {
    const { graph } = this
    for (let at = 0; at < graph.nodeCount; at++) graph.setFlag(graph.order[at]!, SELECTED, false)
  }

  dispose(): void {
    this.isDisposed = true
    cancelAnimationFrame(this.frame)
    clearTimeout(this.restTimer)
    this.resizes?.disconnect()
    this.surface.dispose()
    this.element.remove()
  }
}
