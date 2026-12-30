import {
  type Changes,
  COLLAPSED,
  DIVIDED,
  EXTERNAL,
  FRAME,
  FRAME_HEADER,
  type Graph,
  HEADER,
  isRight,
  kindOf,
  leftPin,
  NONE,
  ROW,
  SELECTED,
  type Texts,
  WARNING
} from '../graph'
import { wireReach } from '../geometry'
import {
  FONT_SIZE,
  HEADERS_SCALE,
  ROWS_SCALE,
  type Scene,
  type Surface,
  TEXT_INSET,
  type Theme
} from '../scene'

/** How much is drawn of a wire that is not drawn as a whole, at each end. */
const STUB = 36
/** More than there will ever be levels, which are 24 bits for the GPU. */
const ABOVE_FRAMES = 2 ** 24
/** Pins are drawn in whole parts of a pixel. Numbers with a fraction would each be an object. */
const PART = 8
/** Cards that left the screen and are kept for others. */
const MOST_SPARE = 64
const SOLID: number[] = []

/** A live card owns its slot and last painted state. Recycle the whole node. */
interface Card extends HTMLDivElement {
  node: number
  /** The frame it was last visible in. */
  seen: number
  /** What its style says already. A card that is dragged only changes its place. */
  width: number
  height: number
  /** Negative while the pointer is on it. */
  look: number
}

const STYLE = `
.catena-world{position:absolute;left:120px;top:120px;transform-origin:0 0}
.catena-card{position:absolute;left:0;top:0;box-sizing:border-box;contain:strict;border-radius:8px;
 border:1px solid var(--catena-border);background:var(--catena-card);font:${FONT_SIZE}px var(--catena-font);
 color:var(--catena-muted);overflow:hidden;white-space:nowrap}
.catena-card>div{position:relative;top:-1px;display:flex;align-items:center;gap:8px;
 height:${ROW}px;padding:0 ${TEXT_INSET - 1}px;box-sizing:border-box}
.catena-card>div:first-child{height:${HEADER}px;font-weight:600;color:var(--catena-text);
 background:color-mix(in srgb,var(--kind) 22%,var(--catena-header));box-shadow:inset 3px 0 var(--kind)}
.catena-card>div>span{overflow:hidden;text-overflow:ellipsis}
.catena-card>div>span:last-child{margin-left:auto;max-width:55%;flex:none;font-weight:400;color:var(--catena-muted)}
.catena-frame{border-radius:12px;border:1px dashed var(--kind);background:color-mix(in srgb,var(--kind) 6%,transparent)}
.catena-frame>div:first-child{height:${FRAME_HEADER}px;margin-bottom:${HEADER - FRAME_HEADER}px;box-shadow:none;background:color-mix(in srgb,var(--kind) 16%,transparent)}
.catena-card>.catena-row{background:color-mix(in srgb,var(--catena-accent) 18%,transparent)}
.catena-collapsed{border-style:solid}
.catena-external{border-style:dashed}
.catena-hovered{border-color:var(--kind)}
.catena-warning{border-color:var(--catena-warning)}
.catena-selected{border:2px solid var(--catena-accent)}
.catena-near .catena-frame>div:first-child{font-size:${FONT_SIZE * 1.4}px}
.catena-far .catena-frame>div:first-child{font-size:${FONT_SIZE * 2.4}px}
`

/**
 * Draws with elements where there is no GPU to draw with. Only what is visible has elements, they
 * are used again for other cards, and moving the camera changes a single style. Wires and pins are
 * on two canvases, below and above the cards.
 */
export class DomSurface implements Surface {
  readonly element = document.createElement('div')
  // Flatten the sparse world into one viewport-sized layer before moving it.
  readonly #camera = document.createElement('div')
  readonly #world = document.createElement('div')
  readonly #under = document.createElement('canvas')
  readonly #over = document.createElement('canvas')
  readonly #underContext = this.#under.getContext('2d')
  readonly #overContext = this.#over.getContext('2d')
  readonly #changes: Changes
  readonly #cards: (Card | undefined)[] = []
  readonly #spare: Card[] = []
  readonly #live: Card[] = []
  /** The wires of each style and those that stand out, and then the pins of each type. */
  readonly #wires: (Path2D | undefined)[] = []
  readonly #paths: (Path2D | undefined)[] = []
  /** One dot of the background, which is drawn again and again. */
  #dot: CanvasPattern | null = null
  readonly #tile = document.createElement('canvas')
  #dotCell = 0
  #frame = 0
  #density = 1
  #theme: Theme | undefined
  #selectedRow: HTMLElement | undefined
  #detail = 2
  #x = 0
  #y = 0
  #scale = 0
  #hover = NONE
  #pin = NONE
  #wire = NONE
  #selected = NONE
  #overlay = false

  constructor(
    private readonly graph: Graph,
    private readonly texts: Texts
  ) {
    this.#changes = graph.watch()
    const { element } = this
    const world = this.#world
    const under = this.#under
    const over = this.#over
    element.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none'
    under.style.cssText = over.style.cssText =
      'position:absolute;left:0;top:0;width:100%;height:100%'
    const style = document.createElement('style')
    style.textContent = STYLE
    this.#camera.style.cssText =
      'position:absolute;inset:-120px;contain:strict;overflow:clip;will-change:transform;transform-origin:0 0'
    this.#camera.append(world)
    element.append(style, under, this.#camera, over)
  }

  setTheme(theme: Theme): void {
    this.#theme = theme
    this.#scale = this.#dotCell = 0
    const { style } = this.element
    for (const name of [
      'card',
      'header',
      'border',
      'text',
      'muted',
      'accent',
      'warning',
      'font'
    ] as const)
      style.setProperty(`--catena-${name}`, theme[name])
    for (const card of this.#live.concat(this.#spare)) card.look = NONE
  }

  resize(width: number, height: number, density: number): void {
    this.#density = density
    this.#scale = this.#dotCell = 0
    this.#under.width = Math.max(1, Math.round(width * density))
    this.#under.height = Math.max(1, Math.round(height * density))
  }

  draw(scene: Scene): boolean {
    const changes = this.#changes
    const world = this.#world
    const theme = this.#theme
    if (!theme) return false
    const { scale } = scene
    const list = scene.visible
    const updated = list.update(scene, changes)
    // Keep the same raster during a gesture while the padded layer covers the view.
    // Rebase at rest so fractional translations and zoom finish at native resolution.
    const zoom = scale / this.#scale
    const x = (this.#x - scene.x) * scale
    const y = (this.#y - scene.y) * scale
    // A programmatic pan can move within the overscan without a gesture.
    const repaint =
      scene.isMoving || zoom !== 1 || x !== -120 || y !== -120 || this.#camera.style.transform
    if (
      scene.isMoving &&
      x <= 0 &&
      y <= 0 &&
      x + (scene.width + 240) * zoom >= scene.width &&
      y + (scene.height + 240) * zoom >= scene.height &&
      zoom <= 1.25
    ) {
      this.#camera.style.transform = `translate(${x + 120}px,${y + 120}px) scale(${zoom})`
    } else {
      this.#scale = scale
      this.#x = scene.x - 120 / scale
      this.#y = scene.y - 120 / scale
      world.style.transform = `translate(${-scene.x * scale}px,${-scene.y * scale}px) scale(${scale})`
      this.#camera.style.transform = ''
    }
    // Don't build hidden rows or text nodes. The header background remains at every zoom.
    const detail = scale < HEADERS_SCALE ? 0 : scale < ROWS_SCALE ? 1 : 2
    const changed = this.#detail !== detail
    this.#detail = detail
    const names = scale < 0.3 ? ' catena-far' : scale < 0.65 ? ' catena-near' : ''
    const className = `catena-world${names}`
    if (world.className !== className) world.className = className

    const { count } = list
    const dirty =
      updated || !this.#dotCell || changes.nodes.count || this.#hover !== scene.hoveredNode
    if (dirty || changed || changes.contents.count) {
      this.#frame++
      for (let at = 0; at < count; at++) {
        const node = scene.visible.data[at]!
        let card = this.#cards[node]
        const isNew = !card
        if (!card) {
          card =
            this.#spare.pop() ?? (this.#world.appendChild(document.createElement('div')) as Card)
          card.node = node
          this.#cards[node] = card
          this.#live.push(card)
          card.style.display = ''
        }
        card.seen = this.#frame
        if (isNew || changed || changes.contents.has(node)) this.#write(card)
        if (isNew || changes.nodes.has(node)) this.#place(card)
        this.#classify(card, theme, scene.hoveredNode)
        if (isNew || changes.order) this.#raise(card)
      }
      for (let at = this.#live.length - 1; at >= 0; at--) {
        const card = this.#live[at]!
        if (card.seen === this.#frame) continue
        this.#cards[card.node] = undefined
        this.#live[at] = this.#live[this.#live.length - 1]!
        this.#live.pop()
        card.style.display = 'none'
        if (this.#spare.length < MOST_SPARE) this.#spare.push(card)
        else card.remove()
      }
    }
    this.#selectRow(scene.selectedRow)
    const overlay = scene.wirePin !== NONE || scene.right > scene.left
    const redraw =
      !!dirty ||
      overlay ||
      this.#overlay ||
      !!changes.rows.count ||
      this.#pin !== scene.hoveredPin ||
      this.#wire !== scene.hoveredWire ||
      this.#selected !== scene.selectedWire
    if (redraw || repaint) {
      this.#drawWires(scene, theme, redraw)
      this.#overlay = overlay
      this.#drawPins(scene, theme, count, redraw)
      this.#hover = scene.hoveredNode
      this.#pin = scene.hoveredPin
      this.#wire = scene.hoveredWire
      this.#selected = scene.selectedWire
    }
    changes.clear()
    return false
  }

  dispose(): void {
    this.graph.unwatch(this.#changes)
    this.element.remove()
  }

  #selectRow(row: number): void {
    const card = row === NONE ? undefined : this.#cards[this.graph.nodeOfRow(row)]
    const index = row === NONE ? 0 : this.graph.indexOfRow(row)
    const element = index ? (card?.children[index] as HTMLElement | undefined) : undefined
    if (element === this.#selectedRow) return
    if (this.#selectedRow) this.#selectedRow.className = ''
    if (element) element.className = 'catena-row'
    this.#selectedRow = element
  }

  /** By its level, since its place among the visible ones changes with every step of the camera. */
  #raise(element: Card): void {
    const { look } = this.graph
    const node = element.node
    const isFrame = look[node * 2]! & FRAME
    element.style.zIndex = `${look[node * 2 + 1]! + (isFrame ? 0 : ABOVE_FRAMES)}`
  }

  #place(card: Card): void {
    const { box } = this.graph
    const at = card.node * 4
    const { style } = card
    style.transform = `translate(${box[at]}px,${box[at + 1]}px)`
    if (card.width !== box[at + 2]) style.width = `${(card.width = box[at + 2]!)}px`
    if (card.height !== box[at + 3]) style.height = `${(card.height = box[at + 3]!)}px`
  }

  #classify(card: Card, theme: Theme, hovered: number): void {
    const look = this.graph.look[card.node * 2]!
    const isHovered = card.node === hovered
    // The look of a card that is there is always more than 1.
    const next = isHovered ? -look : look
    if (next === card.look) return
    card.look = next
    let name = 'catena-card'
    if (look & FRAME) name += ' catena-frame'
    if (look & COLLAPSED) name += ' catena-collapsed'
    if (look & EXTERNAL) name += ' catena-external'
    if (isHovered) name += ' catena-hovered'
    if (look & WARNING) name += ' catena-warning'
    if (look & SELECTED) name += ' catena-selected'
    card.className = name
    card.style.setProperty('--kind', theme.kinds[kindOf(look)] ?? '')
  }

  #write(card: Card): void {
    const { graph, texts } = this
    const first = graph.firstRow[card.node]!
    const detailLevel = graph.hasFlag(card.node, FRAME) ? 2 : this.#detail
    const count = Math.min(graph.rowCount[card.node]!, detailLevel === 2 ? Infinity : 1)
    const rows = card.children
    for (let index = 0; index < count; index++) {
      let row = rows[index] as HTMLElement | undefined
      if (!row) {
        row = document.createElement('div')
        card.append(row)
      }
      const border =
        graph.row[(first + index) * 2 + 1]! & DIVIDED ? '1px solid var(--catena-border)' : ''
      if (row.style.borderTop !== border) row.style.borderTop = border
      if (!detailLevel) {
        if (row.firstChild) row.replaceChildren()
        continue
      }
      if (!row.firstChild)
        row.append(document.createElement('span'), document.createElement('span'))
      const label = texts.label(first + index)
      const detail = texts.detail(first + index)
      if (row.firstChild!.textContent !== label) row.firstChild!.textContent = label
      if (row.lastChild!.textContent !== detail) row.lastChild!.textContent = detail
    }
    while (rows.length > count) card.lastElementChild!.remove()
  }

  #drawWires(scene: Scene, theme: Theme, redraw: boolean): void {
    const { graph } = this
    const context = this.#underContext
    if (!context) return
    this.#clear(context, scene, theme)
    const { scale } = scene
    const { data, count, end: limit } = scene.visible
    // One path per style and strength, because every stroke costs a lot more than its length.
    // Paths are expressed in graph coordinates. A camera move only changes the
    // transform and stroke width until the draw list or interactive state changes.
    const paths = this.#wires
    if (redraw) {
      paths.length = 0
      for (let at = count + 2; at < limit; at += 3) {
        const wire = data[at]!
        if (wire === scene.movedWire) continue
        const from = graph.wireFrom(wire)
        const to = graph.wireTo(wire)
        const y0 = graph.pinY(from)
        const y1 = graph.pinY(to)
        const x0 = graph.pinX(from)
        const x1 = graph.pinX(to)
        const reach = wireReach(x1 - x0, y1 - y0)
        const isActive = scene.isActive(wire)
        const path = (paths[graph.wireStyle(wire) * 2 + Number(isActive)] ??= new Path2D())
        path.moveTo(x0, y0)
        if (graph.isBusy(wire) && !isActive) {
          path.lineTo(x0 + STUB, y0)
          path.moveTo(x1 - STUB, y1)
          path.lineTo(x1, y1)
        } else path.bezierCurveTo(x0 + reach, y0, x1 - reach, y1, x1, y1)
      }
    }
    for (let pass = 0; pass < paths.length; pass++) {
      const path = paths[pass]
      const style = pass >> 1
      const color = theme.wires[style]
      if (!path || !color) continue
      context.strokeStyle = color
      context.globalAlpha = scene.wirePin !== NONE ? 0.2 : pass & 1 ? 1 : 0.7
      context.lineWidth = Math.max(2, 1 / scale) + (pass & 1) / scale
      context.setLineDash(theme.dashed[style] ? [6 / scale, 4 / scale] : SOLID)
      context.stroke(path)
    }
    context.globalAlpha = 1
  }

  /** One path for the pins of each type, and one for those that are filled. */
  #collectPins(scene: Scene, count: number): void {
    const { graph } = this
    const paths = this.#paths
    for (let at = 0; at < count; at++) {
      const node = scene.visible.data[at]!
      const first = leftPin(graph.firstRow[node]!)
      const last = first + graph.rowCount[node]! * 2
      for (let pin = first; pin < last; pin++) {
        const type = graph.pinType(pin)
        if (!type) continue
        const isActive =
          pin === scene.hoveredPin || pin === scene.wireTarget || pin === scene.wirePin
        const isFilled = isActive || graph.firstWire[pin] !== NONE
        const isLegal =
          scene.wirePin !== NONE &&
          isRight(pin) !== isRight(scene.wirePin) &&
          (scene.legalTypes >> type) & 1
        const radius = PART * 4.5 * (isActive ? 1.5 : isLegal ? 1.35 : 1)
        const x = (graph.pinX(pin) * PART) | 0
        const y = (graph.pinY(pin) * PART) | 0
        const left = (x - radius * 0.75) | 0
        const middle = (x + radius * 0.1) | 0
        const height = (radius * 0.9) | 0
        const path = (paths[type * 2 + Number(isFilled)] ??= new Path2D())
        path.moveTo(left, y - height)
        path.lineTo(middle, y - height)
        path.lineTo((x + radius) | 0, y)
        path.lineTo(middle, y + height)
        path.lineTo(left, y + height)
        path.closePath()
      }
    }
  }

  #drawPins(scene: Scene, theme: Theme, count: number, redraw: boolean): void {
    const { graph } = this
    const context = this.#overContext
    if (!context) return
    if (redraw || scene.scale <= 0.2) this.#paths.length = 0
    if (scene.scale > 0.2 && !this.#paths.length) this.#collectPins(scene, count)
    // Release the full-resolution foreground bitmap when it has nothing to draw.
    const over = this.#over
    if (!this.#paths.length && !this.#overlay) {
      if (over.width) over.width = 0
      return
    }
    if (over.width !== this.#under.width) over.width = this.#under.width
    if (over.height !== this.#under.height) over.height = this.#under.height
    this.#clear(context, scene)
    context.scale(1 / PART, 1 / PART)
    context.lineWidth = 1.4 * PART
    for (let at = 0; at < this.#paths.length; at++) {
      const path = this.#paths[at]
      const color = theme.pins[at >> 1]
      if (!path || !color) continue
      const isLegal = scene.wirePin === NONE || (scene.legalTypes >> (at >> 1)) & 1
      context.globalAlpha = isLegal ? 1 : 0.3
      context.fillStyle = at & 1 ? color : theme.card
      context.fill(path)
      context.strokeStyle = color
      context.stroke(path)
    }
    context.scale(PART, PART)
    context.globalAlpha = 1
    if (scene.wirePin !== NONE) {
      const pin = scene.wirePin
      const target = scene.wireTarget
      const x0 = graph.pinX(pin)
      const y0 = graph.pinY(pin)
      const x1 = target === NONE ? scene.wireX : graph.pinX(target)
      const y1 = target === NONE ? scene.wireY : graph.pinY(target)
      // It leaves a pin at the left side to the left.
      const side = isRight(pin) ? 1 : -1
      const reach = side * wireReach(x1 - x0, y1 - y0)
      context.beginPath()
      context.moveTo(x0, y0)
      context.bezierCurveTo(x0 + reach, y0, x1 - reach, y1, x1, y1)
      context.strokeStyle = theme.pins[graph.pinType(pin)]!
      context.lineWidth = 2.5 / scene.scale
      context.stroke()
    }
    if (scene.right > scene.left) {
      context.fillStyle = context.strokeStyle = theme.accent
      context.lineWidth = 1 / scene.scale
      context.beginPath()
      context.rect(scene.left, scene.top, scene.right - scene.left, scene.bottom - scene.top)
      context.globalAlpha = 0.12
      context.fill()
      context.globalAlpha = 0.9
      context.stroke()
    }
  }

  #clear(context: CanvasRenderingContext2D, scene: Scene, theme?: Theme): void {
    const density = this.#density
    const { canvas } = context
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.clearRect(0, 0, canvas.width, canvas.height)
    const scale = scene.scale * density
    if (theme) {
      const step = scene.gridStep(density)
      const cell = Math.ceil(step)
      const dots = this.#dots(context, cell, theme.grid)
      if (dots) {
        // The tile has whole pixels, and the steps between the dots do not.
        const a = step / cell
        dots.setTransform({ a, d: a, e: (-scene.x * scale) % step, f: (-scene.y * scale) % step })
        context.fillStyle = dots
        context.fillRect(0, 0, canvas.width, canvas.height)
      }
    }
    context.setTransform(scale, 0, 0, scale, -scene.x * scale, -scene.y * scale)
  }

  #dots(context: CanvasRenderingContext2D, cell: number, color: string) {
    if (cell === this.#dotCell) return this.#dot
    this.#dotCell = cell
    const tile = this.#tile
    tile.width = tile.height = cell
    const inner = tile.getContext('2d')!
    const size = 1.5 * this.#density
    inner.fillStyle = color
    inner.fillRect(0, 0, size, size)
    return (this.#dot = context.createPattern(tile, 'repeat'))
  }
}
